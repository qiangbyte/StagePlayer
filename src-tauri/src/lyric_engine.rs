//! 歌词模糊匹配与自动翻行引擎（从 lyric_follow.rs 拆分）
//! 负责拼音音节拆分、Smith-Waterman 局部对齐、提前预告/翻行与跟丢兜底。

use pinyin::ToPinyin;

use super::{emit, FollowEvent, LyricLineIn};
// ───────────────────────── 跟词引擎 ─────────────────────────
//
// 思路：把歌词和识别结果都拆成「一个字一个拼音音节」，用局部对齐（Smith-Waterman）
// 找出主领「最新唱到的那个字」落在哪一行、第几个字：
//   - 当前行唱过一半 → 预告下一句（armed，输出屏亮出下一句）
//   - 当前行唱到 ~75%，或唱过 65% 后换气 / 断句 → 提前翻到下一句
//   - 已经唱进后面的行（翻慢了）→ 直接追上
//   - 只往后看几行，中段不往回跳：重复的副歌不会被前面同样的句子抢走
//   - 末句后再唱：可循环回本曲开头；对齐窗口会临时带上开头几句以便接上
//   - 一直有人声却对不上 → 按字数估时长往下推进（跟丢兜底），对上后自动接回

/// 一个字的拼音，拆成声母 / 韵母，便于模糊比较
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Syl {
  pub(super) ini: &'static str,
  pub(super) fin: String,
}

const INITIALS: &[&str] = &[
  "zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "j", "q", "x", "r", "z",
  "c", "s", "y", "w",
];

pub(super) fn split_syl(py: &str) -> Syl {
  for ini in INITIALS {
    if let Some(rest) = py.strip_prefix(ini) {
      if !rest.is_empty() {
        return Syl { ini, fin: rest.to_string() };
      }
    }
  }
  Syl { ini: "", fin: py.to_string() }
}

/// 平翘舌、n/l/r、f/h、零声母 y/w（唱歌和方言口音常见）
pub(super) fn loose_ini(i: &str) -> &str {
  match i {
    "zh" => "z",
    "ch" => "c",
    "sh" => "s",
    "l" | "r" => "n",
    "f" => "h",
    "y" | "w" => "",
    other => other,
  }
}

/// 声母族：清浊 / 送气成对，唱歌时 ASR 常互换
pub(super) fn ini_family(i: &str) -> u8 {
  match loose_ini(i) {
    "" => 0,
    "b" | "p" => 1,
    "d" | "t" => 2,
    "g" | "k" | "h" => 3,
    "j" | "q" | "x" => 4,
    "z" | "c" | "s" => 5,
    "n" => 6,
    "m" => 7,
    other => {
      // 未知声母：用首字节区分，避免全并成一类
      other.as_bytes().first().copied().unwrap_or(99)
    }
  }
}

pub(super) fn loose_fin(f: &str) -> String {
  // 前后鼻音、儿化残留
  let f = f.trim_end_matches('r');
  match f {
    "ang" | "an" => "an".into(),
    "eng" | "en" => "en".into(),
    "ing" | "in" => "in".into(),
    "ong" | "ung" => "ong".into(),
    "iang" | "ian" => "ian".into(),
    "uang" | "uan" => "uan".into(),
    "iong" => "iong".into(),
    "uo" | "o" => "o".into(),
    "ue" | "ve" | "üe" => "ue".into(),
    "iu" | "ou" => "ou".into(),
    "ui" | "uei" | "ei" => "ei".into(),
    "un" | "uen" | "vun" | "vn" | "ün" => "un".into(),
    "ü" | "v" => "u".into(),
    other => other.to_string(),
  }
}

/// 韵母是否像「同一拉长音」：相等，或一个是另一个的核/前缀
pub(super) fn fin_compatible(a: &str, b: &str) -> bool {
  let la = loose_fin(a);
  let lb = loose_fin(b);
  if la == lb {
    return true;
  }
  if la.is_empty() || lb.is_empty() {
    return false;
  }
  // ang→a、ao→a、ai→a、ou→o、ei→e、ong→o
  la.starts_with(&lb) || lb.starts_with(&la)
}

/// 0..1：两个字读音有多像（唱歌错字友好）
pub(super) fn syl_sim(a: &Syl, b: &Syl) -> f32 {
  if a == b {
    return 1.0;
  }
  let ia = loose_ini(a.ini);
  let ib = loose_ini(b.ini);
  let fa = loose_fin(&a.fin);
  let fb = loose_fin(&b.fin);
  let ini_eq = ia == ib;
  let ini_fam = ini_family(a.ini) == ini_family(b.ini);
  let fin_eq = fa == fb;
  let fin_soft = fin_eq || fin_compatible(&a.fin, &b.fin);

  if fin_eq && ini_eq {
    0.92
  } else if fin_eq && ini_fam {
    0.82
  } else if fin_soft && ini_eq {
    0.78
  } else if fin_soft && ini_fam {
    0.68
  } else if fin_eq {
    // 韵母对、声母差一截：仍有用（串音/口齿不清）
    0.55
  } else if fin_soft {
    0.42
  } else if ini_eq && !ia.is_empty() {
    // 同声母不同韵：弱相关（避免 an/ao 完全无关时乱加分）
    if fa.chars().next() == fb.chars().next() {
      0.38
    } else {
      0.22
    }
  } else if ini_fam && fa.chars().next() == fb.chars().next() {
    0.28
  } else {
    0.0
  }
}

/// 文本 → 音节序列（只取汉字；英文、标点、空格忽略）
pub(super) fn to_syls(text: &str) -> Vec<Syl> {
  text
    .chars()
    .filter_map(|c| c.to_pinyin())
    .map(|p| split_syl(p.plain()))
    .collect()
}

/// 唱歌拉长音时 ASR 常把同一字拆成一串同韵母「伪字」，压缩后再对齐。
pub(super) fn collapse_sung_syls(syls: &[Syl]) -> Vec<Syl> {
  let mut out: Vec<Syl> = Vec::with_capacity(syls.len());
  for s in syls {
    if let Some(prev) = out.last_mut() {
      let same_ini = loose_ini(prev.ini) == loose_ini(s.ini);
      let fam_ini = ini_family(prev.ini) == ini_family(s.ini);
      let same_fin = loose_fin(&prev.fin) == loose_fin(&s.fin);
      let soft_fin = fin_compatible(&prev.fin, &s.fin);

      // 完全同音 / 模糊同音重复
      if (same_ini || fam_ini) && (same_fin || soft_fin) {
        // 保留信息更完整的那个（有声母、韵母更长）
        if prev.ini.is_empty() && !s.ini.is_empty() {
          prev.ini = s.ini;
        }
        if s.fin.len() > prev.fin.len() {
          prev.fin = s.fin.clone();
        }
        continue;
      }
      // 拉长音：声母被吃掉，只剩韵母核（啊→a a a）
      if soft_fin && (s.ini.is_empty() || prev.ini.is_empty()) {
        if prev.ini.is_empty() && !s.ini.is_empty() {
          prev.ini = s.ini;
        }
        if s.fin.len() > prev.fin.len() {
          prev.fin = s.fin.clone();
        }
        continue;
      }
      // 连续「同韵核 + 弱声母」：zhāng → ā → áng 一类
      if soft_fin && fam_ini {
        continue;
      }
    }
    out.push(s.clone());
  }
  out
}

#[derive(Clone, Debug)]
pub(super) struct LyricLine {
  pub(super) song_id: u32,
  pub(super) is_title: bool,
  pub(super) syls: Vec<Syl>,
  pub(super) text: String,
  pub(super) section_type: String,
}

pub(super) fn build_lines(raw: &[LyricLineIn]) -> Vec<LyricLine> {
  raw
    .iter()
    .map(|l| LyricLine {
      song_id: l.song_id,
      is_title: l.is_title,
      syls: if l.is_title { Vec::new() } else { to_syls(&l.text) },
      text: l.text.clone(),
      section_type: l.section_type.clone(),
    })
    .collect()
}

/// 只用识别结果最后这么多个字去对齐（更早的是已经翻过去的句子）
const SPOKEN_TAIL: usize = 30;
/// 往后最多看几行（快歌略大，见 align）
const LOOKAHEAD: usize = 5;
/// 对齐分数门槛（稍低：跟上稍快唱速 + 模糊拼音）
const MIN_SCORE: f32 = 1.55;
/// 跳过一行以上（唱漏 / 跳段）要求更高的分数，避免误跳
const SKIP_SCORE: f32 = 3.0;
/// 曲中「再来」回跳：需确认；极高分可一次落地
const BACK_JUMP_SCORE: f32 = 3.35;
const BACK_JUMP_STRONG: f32 = 3.9;
/// 唱过这个比例：输出屏预告下一句
const PREVIEW_AT: f32 = 0.32;
/// 唱过这个比例：直接翻到下一句（提前量；短句会更激进）
const FLIP_AT: f32 = 0.56;
/// 唱过这个比例后遇到换气 / 断句：翻到下一句
const BREATH_FLIP_AT: f32 = 0.40;
/// 换气判定：低于该电平持续一段时间
const BREATH_DB: f32 = -42.0;
const BREATH_MS: f32 = 160.0;
/// 有人声的判定电平（跟丢兜底只在有人声时计时，间奏不会乱翻）
const VOICE_DB: f32 = -40.0;
/// 参考活跃时：更严的人声门（防乐队串音当干声）
const VOICE_DB_WITH_REF: f32 = -34.0;
/// 串音灰区上限（有参考时此区间不当人声）
const BLEED_DB: f32 = -48.0;
/// 参考声道「有能量」电平
const REF_ACTIVE_DB: f32 = -42.0;
/// 参考声道判定为活跃所需累计毫秒
const REF_ACTIVE_MS: f32 = 120.0;

pub(super) struct Align {
  line: usize,
  /// 该行已唱到第几个字（含），从 0 开始
  pos: usize,
  score: f32,
}

pub(super) struct FlipperEngine {
  pub(super) lines: Vec<LyricLine>,
  pub(super) curr: usize,
  pub(super) armed: Option<usize>,
  /// 当前行已唱比例 0..1
  pub(super) progress: f32,
  /// 最近一次对上之后累计的人声时长（毫秒），用于跟丢兜底
  pub(super) voiced_ms: f32,
  /// 当前连续低电平时长（毫秒），用于判定换气
  pub(super) quiet_ms: f32,
  /// 开唱后至少对上过一次：之前（前奏、讲话）不做跟丢兜底
  pub(super) heard: bool,
  /// 当前行是跟丢兜底推过来的（猜的）：允许被识别结果纠正回上一行
  pub(super) guessed: bool,
  /// 唱速估计：>1 偏快；用于下调翻行阈值 / 行时长
  pub(super) tempo_rate: f32,
  /// 曲中回跳候选：(行号, 连续确认次数)
  pub(super) pending_back: Option<(usize, u8)>,
  /// 参考声道近期有能量（Click/鼓组/伴奏）
  pub(super) ref_active: bool,
  pub(super) ref_loud_ms: f32,
  /// 干声处于串音灰区的累计时间（有参考时）
  pub(super) bleed_ms: f32,
}

impl FlipperEngine {
  pub(super) fn new(lines: Vec<LyricLine>, start: usize) -> Self {
    let curr = start.min(lines.len().saturating_sub(1));
    Self {
      lines,
      curr,
      armed: None,
      progress: 0.0,
      voiced_ms: 0.0,
      quiet_ms: 0.0,
      heard: false,
      guessed: false,
      tempo_rate: 1.0,
      pending_back: None,
      ref_active: false,
      ref_loud_ms: 0.0,
      bleed_ms: 0.0,
    }
  }

  /// <1 = 更快翻行 / 更短跟丢时限
  fn tempo_scale(&self) -> f32 {
    if self.tempo_rate >= 1.4 {
      0.74
    } else if self.tempo_rate >= 1.2 {
      0.84
    } else if self.tempo_rate >= 1.08 {
      0.92
    } else {
      1.0
    }
  }

  fn note_tempo_advance(&mut self, dp: f32) {
    // 单次跨度过大多半是对齐追赶，不当作唱速
    if !(0.03..=0.2).contains(&dp) {
      return;
    }
    let sample = (dp * 5.5).clamp(0.65, 1.65);
    self.tempo_rate = self.tempo_rate * 0.78 + sample * 0.22;
  }

  fn lookahead(&self) -> usize {
    if self.tempo_rate >= 1.2 {
      LOOKAHEAD + 1
    } else {
      LOOKAHEAD
    }
  }

  /// 从 curr 起（含）是否还有与 line 相同歌词的其它实例
  fn has_forward_duplicate(&self, line: usize) -> bool {
    let Some(t) = self.lines.get(line).map(|l| l.text.as_str()) else {
      return false;
    };
    if t.is_empty() {
      return false;
    }
    (self.curr..self.lines.len())
      .any(|i| i != line && !self.lines[i].is_title && self.lines[i].text == t)
  }

  /// 跳到某行并落地进度；整句已对上时不立刻翻走
  fn land_on(&mut self, target: usize, p: f32, reason: &str) {
    self.jump_to(target, reason);
    let flip = self.flip_threshold();
    if p >= flip {
      self.progress = (flip - 0.06).clamp(0.35, 0.58);
      self.voiced_ms = 0.0;
      if let Some(n) = self.next_or_loop() {
        self.armed = Some(n);
      }
    } else {
      self.set_progress(p);
    }
  }

  fn next_index(&self) -> Option<usize> {
    let cur_song = self.lines.get(self.curr)?.song_id;
    (self.curr + 1..self.lines.len())
      .find(|&i| !self.lines[i].is_title)
      .filter(|&i| self.lines[i].song_id == cur_song)
  }

  /// 本曲第一句可唱行（跳过标题）
  fn first_index(&self) -> Option<usize> {
    let cur_song = self.lines.get(self.curr)?.song_id;
    self.lines
      .iter()
      .position(|l| l.song_id == cur_song && !l.is_title)
  }

  /// 下一句；已到末句则循环回本曲开头（反复唱）
  fn next_or_loop(&self) -> Option<usize> {
    if let Some(n) = self.next_index() {
      return Some(n);
    }
    let first = self.first_index()?;
    if first != self.curr {
      Some(first)
    } else {
      None
    }
  }

  /// 是否已到本曲末句（后面没有同曲可唱行）
  fn at_song_end(&self) -> bool {
    self.next_index().is_none()
  }

  fn is_section_start(&self, li: usize) -> bool {
    let Some(l) = self.lines.get(li) else {
      return false;
    };
    if l.is_title || l.syls.is_empty() {
      return false;
    }
    if li == 0 {
      return true;
    }
    let prev = &self.lines[li - 1];
    prev.is_title || prev.section_type != l.section_type
  }

  /// 把识别结果末尾对齐到「上一行（只作上下文）+ 当前行 + 后面几行」
  /// 末句 / 同段更早实例：附带回跳候选，方便「再唱一遍」。
  fn align(&self, spoken: &[Syl]) -> Option<Align> {
    let cur_song = self.lines.get(self.curr)?.song_id;
    let from = if self.curr > 0 && self.lines[self.curr - 1].song_id == cur_song {
      self.curr - 1
    } else {
      self.curr
    };
    // 目标串：(行号, 行内位置, 音节)
    let mut target: Vec<(usize, usize, &Syl)> = Vec::new();
    let mut shown = 0;
    let look = self.lookahead();
    for li in from..self.lines.len() {
      let l = &self.lines[li];
      if l.song_id != cur_song {
        break;
      }
      if li > self.curr {
        shown += 1;
        if shown > look {
          break;
        }
      }
      for (k, s) in l.syls.iter().enumerate() {
        target.push((li, k, s));
      }
    }
    // 仅真正末句才把开头接进窗口（避免倒数第二句把第一次副歌拼进来误匹配）
    if self.at_song_end() {
      if let Some(first) = self.first_index() {
        let mut head = 0;
        for li in first..self.curr {
          let l = &self.lines[li];
          if l.song_id != cur_song {
            break;
          }
          if l.is_title || l.syls.is_empty() {
            continue;
          }
          head += 1;
          if head > look + 1 {
            break;
          }
          for (k, s) in l.syls.iter().enumerate() {
            target.push((li, k, s));
          }
        }
      }
    }
    // 曲中「再来」：同 section 更早的段首（及下一句）进窗口
    let cur_sec = self.lines[self.curr].section_type.clone();
    if !cur_sec.is_empty() && !self.at_song_end() {
      let mut instances = 0usize;
      let mut li = self.curr;
      while li > 0 && instances < 3 {
        li -= 1;
        let l = &self.lines[li];
        if l.song_id != cur_song || l.is_title || l.syls.is_empty() {
          continue;
        }
        if l.section_type != cur_sec || !self.is_section_start(li) {
          continue;
        }
        for (k, s) in l.syls.iter().enumerate() {
          target.push((li, k, s));
        }
        if let Some(n) = (li + 1..self.curr).find(|&j| {
          !self.lines[j].is_title
            && !self.lines[j].syls.is_empty()
            && self.lines[j].song_id == cur_song
            && self.lines[j].section_type == cur_sec
        }) {
          for (k, s) in self.lines[n].syls.iter().enumerate() {
            target.push((n, k, s));
          }
        }
        instances += 1;
      }
    }
    if target.is_empty() || spoken.is_empty() {
      return None;
    }
    const GAP: f32 = 0.65;
    let n = spoken.len();
    let m = target.len();
    let mut prev = vec![0f32; m + 1];
    let mut cur = vec![0f32; m + 1];
    for i in 1..=n {
      cur[0] = 0.0;
      for j in 1..=m {
        let sub = 2.0 * syl_sim(&spoken[i - 1], target[j - 1].2) - 1.0;
        cur[j] = (prev[j - 1] + sub)
          .max(prev[j] - GAP)
          .max(cur[j - 1] - GAP)
          .max(0.0);
      }
      std::mem::swap(&mut prev, &mut cur);
    }
    // 调整分：前方行加分；「后面还有相同歌词」的早实例重罚（副歌消歧）
    let mut best_j = 0;
    let mut best = f32::NEG_INFINITY;
    for j in 1..=m {
      let (line, _, _) = target[j - 1];
      let mut adj = prev[j];
      if line >= self.curr {
        adj += 0.45;
        if line == self.curr {
          adj += 0.15;
        } else if Some(line) == self.next_index() {
          adj += 0.08;
        }
      } else {
        adj -= 0.2;
        if self.has_forward_duplicate(line) {
          adj -= 0.85; // 第二次副歌时不要吸回第一次
        }
      }
      if adj > best + 1e-4 {
        best = adj;
        best_j = j;
      } else if (adj - best).abs() <= 0.12 && best_j > 0 {
        let (bl, _, _) = target[best_j - 1];
        let prefer = match (line >= self.curr, bl >= self.curr) {
          (true, false) => true,
          (false, true) => false,
          (true, true) => line < bl,
          (false, false) => line > bl,
        };
        if prefer {
          best = adj;
          best_j = j;
        }
      }
    }
    if best_j == 0 {
      return None;
    }
    let (line, pos, _) = target[best_j - 1];
    // 对外仍用原始 SW 分，避免门槛被 bonus 抬歪
    Some(Align {
      line,
      pos,
      score: prev[best_j],
    })
  }

  pub(super) fn on_asr_partial(&mut self, spoken: &str) {
    let Some(curr_line) = self.lines.get(self.curr).cloned() else {
      return;
    };

    // 主领 / 导播口令
    if spoken.contains("从头") || spoken.contains("第一段") {
      let song = curr_line.song_id;
      if let Some(pos) = self.lines.iter().position(|l| l.song_id == song && !l.is_title) {
        if pos != self.curr {
          self.jump_to(pos, "主领口令：跳回本曲开头");
          return;
        }
      }
    }
    if spoken.contains("再来") || spoken.contains("再唱") || spoken.contains("重来") {
      if let Some(pos) = self.prev_section_start() {
        if pos != self.curr {
          self.jump_to(pos, "口令：再来 → 上一段开头");
          return;
        }
      }
    }
    if spoken.contains("副歌") {
      if let Some(pos) = self.nearest_section_start("chorus", true) {
        if pos != self.curr {
          self.jump_to(pos, "口令：跳副歌");
          return;
        }
      }
    }

    let all = collapse_sung_syls(&to_syls(spoken));
    let tail = &all[all.len().saturating_sub(SPOKEN_TAIL)..];
    if let Some(a) = self.align(tail) {
      if a.score >= MIN_SCORE {
        self.heard = true;
      }
      if a.line < self.curr {
        let len = self.lines[a.line].syls.len().max(1);
        let p = (a.pos + 1) as f32 / len as f32;
        // 有前方同文实例时，禁止弱回跳（副歌消歧）
        let blocked_dup = self.has_forward_duplicate(a.line) && a.score < BACK_JUMP_STRONG;
        if self.guessed && a.score >= MIN_SCORE && p < 0.85 {
          self.pending_back = None;
          self.land_on(a.line, p, "兜底推快了：退回主领所在行");
        } else if self.at_song_end() && a.score >= MIN_SCORE {
          self.pending_back = None;
          self.land_on(a.line, p, "再唱一遍：回到匹配句");
        } else if blocked_dup {
          self.pending_back = None;
        } else if a.score >= BACK_JUMP_SCORE {
          let is_sec = self.is_section_start(a.line);
          let need = if a.score >= BACK_JUMP_STRONG && is_sec {
            1
          } else if is_sec {
            2
          } else {
            2
          };
          let cnt = match self.pending_back {
            Some((l, c)) if l == a.line => c.saturating_add(1),
            _ => 1,
          };
          self.pending_back = Some((a.line, cnt));
          if cnt >= need {
            self.pending_back = None;
            self.land_on(a.line, p, "高分回跳：疑似再来/副歌");
          }
        } else {
          self.pending_back = None;
        }
      } else if a.line > self.curr {
        self.pending_back = None;
        let fast = self.tempo_rate >= 1.1;
        let need = if Some(a.line) == self.next_index() {
          MIN_SCORE
        } else if fast {
          (SKIP_SCORE - 0.45).max(MIN_SCORE + 0.35)
        } else {
          SKIP_SCORE
        };
        if a.score >= need {
          let len = self.lines[a.line].syls.len().max(1);
          let p = (a.pos + 1) as f32 / len as f32;
          self.land_on(a.line, p, "已唱到这一句：追上");
        }
      } else if a.line == self.curr && a.score >= MIN_SCORE {
        self.pending_back = None;
        let len = curr_line.syls.len().max(1);
        let p = (a.pos + 1) as f32 / len as f32;
        if p > self.progress {
          self.note_tempo_advance(p - self.progress);
          self.set_progress(p);
        } else if p + 0.18 < self.progress
          && self.progress < self.flip_threshold() * 0.94
          && a.score >= MIN_SCORE + 0.3
        {
          self.progress = p;
          self.armed = None;
          self.voiced_ms = 0.0;
        }
        self.voiced_ms = 0.0;
      }
    }

    emit(FollowEvent {
      kind: "partial".into(),
      message: "识别中".into(),
      text: Some(spoken.to_string()),
      index: Some(self.curr),
      preview: self.armed,
      rms_db: None,
      percent: Some((self.progress * 100.0).clamp(0.0, 100.0)),
      busy: true,
    });
  }

  /// 当前段或更早：同 type 最近段首；prefer_back=true 时优先当前之前
  fn nearest_section_start(&self, sec: &str, prefer_back: bool) -> Option<usize> {
    let song = self.lines.get(self.curr)?.song_id;
    let mut best: Option<usize> = None;
    for (i, l) in self.lines.iter().enumerate() {
      if l.song_id != song || l.is_title || l.section_type != sec || !self.is_section_start(i) {
        continue;
      }
      if prefer_back {
        if i <= self.curr {
          best = Some(i);
        } else if best.is_none() {
          best = Some(i);
        }
      } else if i >= self.curr {
        return Some(i);
      } else {
        best = Some(i);
      }
    }
    best
  }

  fn prev_section_start(&self) -> Option<usize> {
    let song = self.lines.get(self.curr)?.song_id;
    let mut prev = None;
    for i in 0..=self.curr {
      if self.lines[i].song_id == song && self.is_section_start(i) {
        if i < self.curr {
          prev = Some(i);
        } else if prev.is_none() {
          prev = Some(i);
        }
      }
    }
    prev
  }

  pub(super) fn flip_threshold(&self) -> f32 {
    let n = self.lines.get(self.curr).map(|l| l.syls.len()).unwrap_or(6);
    let base = if n <= 3 {
      0.42
    } else if n <= 5 {
      0.48
    } else if n <= 8 {
      FLIP_AT
    } else {
      0.62
    };
    (base * self.tempo_scale()).clamp(0.36, 0.70)
  }

  pub(super) fn set_progress(&mut self, p: f32) {
    self.progress = p;
    self.voiced_ms = 0.0;
    if p >= self.flip_threshold() {
      if let Some(n) = self.next_or_loop() {
        let wrap = self.at_song_end();
        self.jump_to(
          n,
          if wrap {
            "末句唱完：循环回开头"
          } else {
            "快唱完这一句：提前翻下一句"
          },
        );
      }
      return;
    }
    let preview_at = (PREVIEW_AT * self.tempo_scale()).clamp(0.28, PREVIEW_AT);
    if p >= preview_at && self.armed.is_none() {
      if let Some(n) = self.next_or_loop() {
        self.armed = Some(n);
        let wrap = self.at_song_end();
        emit(FollowEvent {
          kind: "armed".into(),
          message: if wrap {
            "末句过半：预告回开头".into()
          } else {
            "已唱过半：预告下一句".into()
          },
          text: Some(self.lines[n].text.clone()),
          index: Some(self.curr),
          preview: Some(n),
          rms_db: None,
          percent: Some(p * 100.0),
          busy: true,
        });
      }
    }
  }

  /// sidecar 断句（通常是一口气唱完、换气停顿）
  pub(super) fn on_endpoint(&mut self) {
    let breath_at = (BREATH_FLIP_AT * self.tempo_scale()).clamp(0.32, BREATH_FLIP_AT);
    if self.progress >= breath_at {
      if let Some(n) = self.next_or_loop() {
        let wrap = self.at_song_end();
        self.jump_to(
          n,
          if wrap {
            "末句断句：循环回开头"
          } else {
            "断句：翻下一句"
          },
        );
      }
    }
  }

  /// 参考声道能量：间奏判定 + 收紧跟丢兜底
  pub(super) fn on_ref_energy(&mut self, ref_db: Option<f32>, ms: f32) {
    match ref_db {
      Some(db) if db > REF_ACTIVE_DB => {
        self.ref_loud_ms = (self.ref_loud_ms + ms).min(6000.0);
        self.ref_active = self.ref_loud_ms >= REF_ACTIVE_MS;
      }
      _ => {
        self.ref_loud_ms = (self.ref_loud_ms - ms * 2.8).max(0.0);
        if self.ref_loud_ms < 60.0 {
          self.ref_active = false;
        }
      }
    }
  }

  /// 每块麦克风音频调用一次：rms 电平 + 该块时长（毫秒）
  pub(super) fn on_rms(&mut self, rms_db: f32, ms: f32) {
    let breath_at = (BREATH_FLIP_AT * self.tempo_scale()).clamp(0.28, BREATH_FLIP_AT);
    let voice_gate = if self.ref_active {
      VOICE_DB_WITH_REF
    } else {
      VOICE_DB
    };

    // 有参考时：中等电平当串音，不计人声、不换气翻
    if self.ref_active && rms_db >= BLEED_DB && rms_db <= voice_gate {
      self.bleed_ms = (self.bleed_ms + ms).min(4000.0);
      self.quiet_ms = 0.0;
      return;
    }
    self.bleed_ms = (self.bleed_ms - ms).max(0.0);

    if rms_db < BREATH_DB {
      // 干声静、参考仍响 → 间奏；进度不高时绝不换气翻
      if self.ref_active && self.progress < (breath_at + 0.12).min(0.55) {
        self.quiet_ms = 0.0;
      } else {
        self.quiet_ms += ms;
        if self.quiet_ms >= BREATH_MS && self.progress >= breath_at {
          if let Some(n) = self.next_or_loop() {
            let wrap = self.at_song_end();
            self.jump_to(
              n,
              if wrap {
                "末句换气：循环回开头"
              } else {
                "换气：提前翻下一句"
              },
            );
            return;
          }
        }
      }
    } else {
      self.quiet_ms = 0.0;
    }

    if rms_db > voice_gate {
      // 参考活跃且尚未对上过：前奏/过门，不跟丢推进
      if self.ref_active && !self.heard {
        return;
      }
      self.voiced_ms += ms;
      let mut limit = self.est_line_ms(self.curr) * 1.55;
      if self.ref_active {
        limit *= 1.65; // 有参考轨时明显少瞎推
      }
      if self.bleed_ms > 400.0 {
        limit *= 1.2;
      }
      if self.heard && self.voiced_ms > limit {
        if let Some(n) = self.next_or_loop() {
          let wrap = self.at_song_end();
          self.jump_to(
            n,
            if wrap {
              "末句跟丢：循环回开头"
            } else {
              "跟丢兜底：按时长推进"
            },
          );
          self.guessed = true;
        } else {
          self.voiced_ms = 0.0;
        }
      }
    }
  }

  /// 按字数估一句大概唱多久（偏快：跟上稍快唱速的跟丢兜底）
  fn est_line_ms(&self, i: usize) -> f32 {
    let chars = self.lines.get(i).map(|l| l.syls.len()).unwrap_or(0) as f32;
    let base = (980.0 + chars * 240.0).clamp(1200.0, 6500.0);
    (base * self.tempo_scale()).clamp(900.0, 6500.0)
  }

  fn jump_to(&mut self, target: usize, reason: &str) {
    if target >= self.lines.len() || target == self.curr {
      return;
    }
    self.curr = target;
    self.armed = None;
    self.progress = 0.0;
    self.voiced_ms = 0.0;
    self.quiet_ms = 0.0;
    self.bleed_ms = 0.0;
    self.guessed = false;
    self.pending_back = None;
    emit(FollowEvent {
      kind: "jump".into(),
      message: reason.into(),
      text: Some(self.lines[target].text.clone()),
      index: Some(target),
      preview: self.next_or_loop().filter(|&i| i != target),
      rms_db: None,
      percent: Some(0.0),
      busy: true,
    });
  }

  pub(super) fn sync(&mut self, idx: usize) {
    if idx < self.lines.len() {
      self.curr = idx;
      self.armed = None;
      self.progress = 0.0;
      self.voiced_ms = 0.0;
      self.quiet_ms = 0.0;
      self.bleed_ms = 0.0;
      self.guessed = false;
      self.heard = false;
      self.pending_back = None;
      self.tempo_rate = 1.0;
    }
  }
}
