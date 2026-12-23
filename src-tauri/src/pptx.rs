use base64::Engine as _;
use roxmltree::Node;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::Read;


/// OOXML 关系属性命名空间（r:id / r:embed）
const REL_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/// 读取 r:id / r:embed，避免与无命名空间的 id 属性冲突
fn attr_r<'a>(n: Node<'a, '_>, local: &str) -> Option<&'a str> {
    n.attribute((REL_NS, local)).or_else(|| {
        n.attributes()
            .find(|a| a.name() == local && a.namespace().is_some())
            .map(|a| a.value())
    })
}

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use zip::ZipArchive;

/// 文本框（坐标为相对幻灯片宽高的百分比 0-100）
#[derive(Serialize, Clone, Debug)]
pub struct TextBox {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub lines: Vec<TextLine>,
}

#[derive(Serialize, Clone, Debug)]
pub struct TextLine {
    pub text: String,
    pub size: Option<f64>, // pt
    pub color: Option<String>,
    pub bold: bool,
    pub align: String, // l | ctr | r | just
}

#[derive(Serialize, Clone, Debug)]
pub struct Picture {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub src: String, // 本地缓存文件路径（前端转 asset URL）；落盘失败时为 data url
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Slide {
    pub index: usize,
    pub background: Option<String>,
    pub bg_color: Option<String>,
    pub text_boxes: Vec<TextBox>,
    pub pictures: Vec<Picture>,
    /// 整页位图（PowerPoint 导出）：有则前端原样显示，不再用 HTML 近似重绘
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raster: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct PptxDoc {
    pub name: String,
    pub slide_width: f64,  // emu
    pub slide_height: f64, // emu
    pub slides: Vec<Slide>,
}

fn ext_mime(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "tiff" | "tif" => "image/tiff",
        _ => "application/octet-stream",
    }
}

fn read_zip_entry<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Option<Vec<u8>> {
    // OOXML 规范要求用 `/`；少数 Windows 工具会写成 `\`，两边都试
    let candidates = [name, &name.replace('/', "\\")];
    for cand in candidates {
        if let Ok(mut f) = archive.by_name(cand) {
            let mut buf = Vec::new();
            if f.read_to_end(&mut buf).is_ok() {
                return Some(buf);
            }
        }
    }
    // 再按规范化名字扫一遍（兼容混用分隔符 / 前导 ./）
    let want = name.replace('\\', "/").trim_start_matches("./").to_string();
    for i in 0..archive.len() {
        let Ok(mut f) = archive.by_index(i) else { continue };
        let entry = f.name().replace('\\', "/").trim_start_matches("./").to_string();
        if entry != want {
            continue;
        }
        let mut buf = Vec::new();
        if f.read_to_end(&mut buf).is_ok() {
            return Some(buf);
        }
    }
    None
}

/// 媒体缓存保留的文稿版本数（每个文稿+修改时间一份目录）
const MEDIA_KEEP: usize = 30;

/// 本文稿版本的媒体缓存目录：路径 + 修改时间 + 大小 决定，文稿改动后自动换新目录
fn media_dir(cache_root: &Path, canon: &Path) -> Option<PathBuf> {
    let meta = fs::metadata(canon).ok()?;
    let mut h = Sha256::new();
    h.update(canon.to_string_lossy().as_bytes());
    if let Ok(t) = meta.modified() {
        if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
            h.update(d.as_secs().to_le_bytes());
        }
    }
    h.update(meta.len().to_le_bytes());
    let key = format!("{:x}", h.finalize());
    let root = cache_root.join("pptx-media");
    let dir = root.join(&key[..16]);
    if !dir.is_dir() {
        fs::create_dir_all(&dir).ok()?;
        prune_media(&root);
    }
    Some(dir)
}

/// 只保留最近 MEDIA_KEEP 个文稿的媒体目录
fn prune_media(root: &Path) {
    let Ok(rd) = fs::read_dir(root) else { return };
    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| {
            let t = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (t, e.path())
        })
        .collect();
    if dirs.len() <= MEDIA_KEEP {
        return;
    }
    dirs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in dirs.into_iter().skip(MEDIA_KEEP) {
        let _ = fs::remove_dir_all(p);
    }
}

/// 媒体落盘（同版本只写一次）并返回本地路径；
static PPTX_PART_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static COM_EXPORT_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

fn is_renderable_pptx_image(name: &str) -> bool {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "tif" | "tiff" | "ico" | "emf" | "wmf"
    )
}

/// 图片走 asset 协议：事件推送只带路径，浏览器可缓存解码结果，JS 堆不再常驻 base64
fn media_src(dir: Option<&Path>, bytes: &[u8], name: &str) -> String {
    if let Some(dir) = dir {
        let safe: String = name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
            .collect();
        let p = dir.join(&safe);
        let ok = p.is_file() || {
            // 先写唯一临时文件再改名，避免并发解析撞文件或中断留下半截图片
            let seq = PPTX_PART_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let tmp = dir.join(format!("{safe}.part.{}.{seq}", std::process::id()));
            let written = fs::write(&tmp, bytes).is_ok() && (fs::rename(&tmp, &p).is_ok() || p.is_file());
            if !written {
                let _ = fs::remove_file(&tmp);
            }
            written
        };
        if ok {
            return p.to_string_lossy().into_owned();
        }
    }
    data_url(bytes, name)
}

fn data_url(bytes: &[u8], name: &str) -> String {
    let ext = name.rsplit('.').next().unwrap_or("");
    format!(
        "data:{};base64,{}",
        ext_mime(ext),
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// 解析 rels 文件，返回 rId -> Target 的映射
fn parse_rels(xml: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Ok(doc) = roxmltree::Document::parse(xml) {
        for rel in doc.descendants().filter(|n| n.has_tag_name("Relationship")) {
            if let (Some(id), Some(target)) = (
                rel.attribute("Id"),
                rel.attribute("Target"),
            ) {
                map.insert(id.to_string(), target.to_string());
            }
        }
    }
    map
}

#[derive(Clone, Copy)]
struct RectPct {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl RectPct {
    fn full() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            w: 100.0,
            h: 100.0,
        }
    }
}

fn emu_percent(v: i64, total: i64) -> f64 {
    if total == 0 {
        0.0
    } else {
        (v as f64 / total as f64) * 100.0
    }
}

/// 从 xfrm 节点读取位置（返回百分比）
fn read_xfrm(xfrm: Node, cx: i64, cy: i64) -> Option<(f64, f64, f64, f64)> {
    let off = xfrm.children().find(|n| n.tag_name().name() == "off")?;
    let ext = xfrm.children().find(|n| n.tag_name().name() == "ext")?;
    let x = off.attribute("x")?.parse::<i64>().ok()?;
    let y = off.attribute("y")?.parse::<i64>().ok()?;
    let w = ext.attribute("cx")?.parse::<i64>().ok()?;
    let h = ext.attribute("cy")?.parse::<i64>().ok()?;
    Some((
        emu_percent(x, cx),
        emu_percent(y, cy),
        emu_percent(w.max(1), cx),
        emu_percent(h.max(1), cy),
    ))
}

/// 读取组合形状 <p:grpSpPr><a:xfrm> 的外框与子坐标系映射
fn read_grp_xfrm(grp: Node, parent: RectPct, cx: i64, cy: i64) -> Option<(RectPct, i64, i64, i64, i64)> {
    let grp_pr = grp.children().find(|n| n.tag_name().name() == "grpSpPr")?;
    let xfrm = grp_pr.children().find(|n| n.tag_name().name() == "xfrm")?;
    let off = xfrm.children().find(|n| n.tag_name().name() == "off")?;
    let ext = xfrm.children().find(|n| n.tag_name().name() == "ext")?;
    let x = off.attribute("x")?.parse::<i64>().ok()?;
    let y = off.attribute("y")?.parse::<i64>().ok()?;
    let w = ext.attribute("cx")?.parse::<i64>().ok()?.max(1);
    let h = ext.attribute("cy")?.parse::<i64>().ok()?.max(1);
    let ch_off = xfrm.children().find(|n| n.tag_name().name() == "chOff");
    let ch_ext = xfrm.children().find(|n| n.tag_name().name() == "chExt");
    let ch_x = ch_off.and_then(|n| n.attribute("x")?.parse::<i64>().ok()).unwrap_or(x);
    let ch_y = ch_off.and_then(|n| n.attribute("y")?.parse::<i64>().ok()).unwrap_or(y);
    let ch_w = ch_ext.and_then(|n| n.attribute("cx")?.parse::<i64>().ok()).unwrap_or(w).max(1);
    let ch_h = ch_ext.and_then(|n| n.attribute("cy")?.parse::<i64>().ok()).unwrap_or(h).max(1);
    // 将组的外框映射到父百分比坐标系
    let gx = parent.x + emu_percent(x, cx) * (parent.w / 100.0);
    let gy = parent.y + emu_percent(y, cy) * (parent.h / 100.0);
    let gw = emu_percent(w, cx) * (parent.w / 100.0);
    let gh = emu_percent(h, cy) * (parent.h / 100.0);
    Some((RectPct { x: gx, y: gy, w: gw, h: gh }, ch_x, ch_y, ch_w, ch_h))
}

fn map_child_xfrm(xfrm: Node, frame: RectPct, ref_x: i64, ref_y: i64, ref_w: i64, ref_h: i64) -> Option<(f64, f64, f64, f64)> {
    let off = xfrm.children().find(|n| n.tag_name().name() == "off")?;
    let ext = xfrm.children().find(|n| n.tag_name().name() == "ext")?;
    let x = off.attribute("x")?.parse::<i64>().ok()?;
    let y = off.attribute("y")?.parse::<i64>().ok()?;
    let w = ext.attribute("cx")?.parse::<i64>().ok()?.max(1);
    let h = ext.attribute("cy")?.parse::<i64>().ok()?.max(1);
    let rw = ref_w.max(1) as f64;
    let rh = ref_h.max(1) as f64;
    Some((
        frame.x + ((x - ref_x) as f64 / rw) * frame.w,
        frame.y + ((y - ref_y) as f64 / rh) * frame.h,
        (w as f64 / rw) * frame.w,
        (h as f64 / rh) * frame.h,
    ))
}

fn normalize_hex(v: &str) -> Option<String> {
    let s = v.trim().trim_start_matches('#');
    if s.len() == 6 && s.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(format!("#{}", s.to_ascii_uppercase()))
    } else if s.len() == 8 && s.chars().all(|c| c.is_ascii_hexdigit()) {
        // AARRGGBB → #RRGGBB
        Some(format!("#{}", s[2..].to_ascii_uppercase()))
    } else {
        None
    }
}

/// 解析 theme 色板（ppt/theme/theme1.xml）
fn parse_theme_colors(xml: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(doc) = roxmltree::Document::parse(xml) else {
        return map;
    };
    let Some(scheme) = doc.descendants().find(|n| n.tag_name().name() == "clrScheme") else {
        return map;
    };
    for child in scheme.children().filter(|n| n.is_element()) {
        let name = child.tag_name().name().to_string();
        if let Some(c) = extract_color_raw(child, None) {
            map.insert(name, c);
        }
    }
    // 别名
    if let Some(v) = map.get("dk1").cloned() {
        map.insert("tx1".into(), v);
    }
    if let Some(v) = map.get("lt1").cloned() {
        map.insert("bg1".into(), v);
    }
    if let Some(v) = map.get("dk2").cloned() {
        map.insert("tx2".into(), v);
    }
    if let Some(v) = map.get("lt2").cloned() {
        map.insert("bg2".into(), v);
    }
    map
}

fn default_scheme_color(name: &str) -> &'static str {
    match name {
        "tx1" | "dk1" => "#000000",
        "bg1" | "lt1" => "#FFFFFF",
        "tx2" | "dk2" => "#1F2937",
        "bg2" | "lt2" => "#E5E7EB",
        "accent1" => "#3B82F6",
        "accent2" => "#EF4444",
        "accent3" => "#10B981",
        "accent4" => "#F59E0B",
        "accent5" => "#8B5CF6",
        "accent6" => "#EC4899",
        "hlink" => "#0563C1",
        "folHlink" => "#954F72",
        _ => "#FFFFFF",
    }
}

/// 提取颜色：srgbClr / sysClr(lastClr) / schemeClr（可带主题表）
fn extract_color_raw(node: Node, theme: Option<&HashMap<String, String>>) -> Option<String> {
    for child in node.descendants() {
        let tag = child.tag_name().name();
        if tag == "srgbClr" {
            if let Some(v) = child.attribute("val") {
                if let Some(hex) = normalize_hex(v) {
                    return Some(hex);
                }
            }
        }
        if tag == "sysClr" {
            if let Some(v) = child.attribute("lastClr").or_else(|| child.attribute("val")) {
                if let Some(hex) = normalize_hex(v) {
                    return Some(hex);
                }
            }
        }
        if tag == "schemeClr" {
            let v = child.attribute("val")?;
            if let Some(theme) = theme {
                if let Some(c) = theme.get(v) {
                    return Some(c.clone());
                }
            }
            return Some(default_scheme_color(v).to_string());
        }
    }
    None
}

fn extract_color(node: Node) -> Option<String> {
    extract_color_raw(node, None)
}

fn extract_color_theme(node: Node, theme: &HashMap<String, String>) -> Option<String> {
    extract_color_raw(node, Some(theme))
}

fn join_ppt_path(base_file: &str, target: &str) -> String {
    let t = target.replace('\\', "/");
    let t = t.trim_start_matches('/');
    if t.starts_with("ppt/") {
        return t.to_string();
    }
    let dir = base_file
        .replace('\\', "/")
        .rsplit_once('/')
        .map(|(d, _)| d.to_string())
        .unwrap_or_else(|| "ppt".into());
    let mut stack: Vec<String> = dir.split('/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
    for p in t.split('/') {
        if p == ".." {
            stack.pop();
        } else if p != "." && !p.is_empty() {
            stack.push(p.to_string());
        }
    }
    stack.join("/")
}

/// 从 cSld（幻灯片/版式/母版）读取背景色或背景图
fn read_background(
    root: Node,
    cx: i64,
    cy: i64,
    rels: &HashMap<String, String>,
    media: &HashMap<String, String>,
    theme: &HashMap<String, String>,
) -> (Option<String>, Option<String>) {
    let mut background = None;
    let mut bg_color = None;

    if let Some(bg) = root.descendants().find(|n| n.tag_name().name() == "bg") {
        if let Some(blip) = bg.descendants().find(|n| n.tag_name().name() == "blip") {
            if let Some(rid) = attr_r(blip, "embed") {
                if let Some(target) = rels.get(rid) {
                    let name = target.rsplit('/').next().unwrap_or("");
                    if let Some(src) = media.get(name) {
                        background = Some(src.clone());
                    }
                }
            }
        }
        if bg_color.is_none() {
            bg_color = extract_color_theme(bg, theme);
        }
    }

    // 绿幕等场景：整页矩形色块当作背景（无文字、覆盖 ≥90%）
    if bg_color.is_none() && background.is_none() {
        bg_color = find_fullbleed_solid(root, cx, cy, theme);
    }

    (background, bg_color)
}

fn find_fullbleed_solid(
    root: Node,
    cx: i64,
    cy: i64,
    theme: &HashMap<String, String>,
) -> Option<String> {
    let mut best: Option<(f64, String)> = None;
    for sp in root.descendants().filter(|n| n.tag_name().name() == "sp") {
        let has_text = sp.descendants().any(|n| {
            n.tag_name().name() == "t"
                && n.text().map(|t| !t.trim().is_empty()).unwrap_or(false)
        });
        if has_text {
            continue;
        }
        let Some(sp_pr) = sp.children().find(|n| n.tag_name().name() == "spPr") else {
            continue;
        };
        // 必须有实心填充
        if sp_pr
            .descendants()
            .find(|n| n.tag_name().name() == "solidFill")
            .is_none()
        {
            continue;
        }
        let Some(xfrm) = sp_pr.children().find(|n| n.tag_name().name() == "xfrm") else {
            continue;
        };
        let Some((x, y, w, h)) = read_xfrm(xfrm, cx, cy) else {
            continue;
        };
        if x > 8.0 || y > 8.0 || w < 85.0 || h < 85.0 {
            continue;
        }
        let Some(color) = extract_color_theme(sp_pr, theme) else {
            continue;
        };
        let area = w * h;
        if best.as_ref().map(|(a, _)| area > *a).unwrap_or(true) {
            best = Some((area, color));
        }
    }
    best.map(|(_, c)| c)
}

fn font_size_from(node: Node) -> Option<f64> {
    node.attribute("sz")
        .and_then(|s| s.parse::<f64>().ok())
        .map(|v| v / 100.0)
}

/// 解析一个形状（文本框），支持组合形状坐标系映射
fn parse_text_box_mapped(
    sp: Node,
    frame: RectPct,
    ref_x: i64,
    ref_y: i64,
    ref_w: i64,
    ref_h: i64,
    cy: i64,
) -> Option<TextBox> {
    let sp_pr = sp.children().find(|n| n.tag_name().name() == "spPr")?;
    let xfrm = sp_pr.children().find(|n| n.tag_name().name() == "xfrm")?;
    let (x, y, w, h) = map_child_xfrm(xfrm, frame, ref_x, ref_y, ref_w, ref_h)?;

    read_text_body(sp, (x, y, w, h), cy)
}

fn read_text_body(sp: Node, (x, y, w, h): (f64, f64, f64, f64), cy: i64) -> Option<TextBox> {
    let tx_body = sp.children().find(|n| n.tag_name().name() == "txBody")?;
    let mut lines = Vec::new();
    for para in tx_body.children().filter(|n| n.tag_name().name() == "p") {
        let align = para
            .children()
            .find(|n| n.tag_name().name() == "pPr")
            .and_then(|p| p.attribute("algn"))
            .unwrap_or("l")
            .to_string();

        // 段落内可能多个 run；若无 run 但有 a:br/a:fld 仍取文本
        let mut text = String::new();
        let mut size: Option<f64> = None;
        let mut def_size: Option<f64> = None;
        let mut color: Option<String> = None;
        let mut bold = false;
        for r in para.descendants() {
            let tag = r.tag_name().name();
            if tag == "rPr" {
                if size.is_none() {
                    size = font_size_from(r);
                }
                if color.is_none() {
                    color = extract_color(r);
                }
                if r.attribute("b") == Some("1") {
                    bold = true;
                }
            } else if tag == "defRPr" || tag == "endParaRPr" {
                if def_size.is_none() {
                    def_size = font_size_from(r);
                }
            }
            if tag == "t" {
                if let Some(t) = r.text() {
                    text.push_str(t);
                }
            }
            if tag == "br" {
                text.push('\n');
            }
        }
        if size.is_none() {
            size = def_size;
        }
        if !text.trim().is_empty() {
            // 字号转换为占幻灯片高度的百分比（1pt = 12700 EMU）
            let size_pct = size.map(|pt| pt * 12700.0 / cy as f64 * 100.0);
            for seg in text.split('\n') {
                lines.push(TextLine {
                    text: seg.to_string(),
                    size: size_pct,
                    color: color.clone(),
                    bold,
                    align: align.clone(),
                });
            }
        }
    }

    if lines.is_empty() {
        None
    } else {
        Some(TextBox { x, y, w, h, lines })
    }
}

/// 解析一个图片，支持组合形状坐标系映射
fn parse_picture_mapped(
    pic: Node,
    frame: RectPct,
    ref_x: i64,
    ref_y: i64,
    ref_w: i64,
    ref_h: i64,
    rels: &HashMap<String, String>,
    media: &HashMap<String, String>,
) -> Option<Picture> {
    let sp_pr = pic.children().find(|n| n.tag_name().name() == "spPr")?;
    let xfrm = sp_pr.children().find(|n| n.tag_name().name() == "xfrm")?;
    let (x, y, w, h) = map_child_xfrm(xfrm, frame, ref_x, ref_y, ref_w, ref_h)?;

    let blip = pic
        .descendants()
        .find(|n| n.tag_name().name() == "blip")?;
    let rid = attr_r(blip, "embed")?;
    let target = rels.get(rid)?;
    let media_name = target.rsplit('/').next()?;
    let src = media.get(media_name)?.clone();
    Some(Picture { x, y, w, h, src })
}

#[allow(clippy::too_many_arguments)]
fn collect_sp_tree(
    node: Node,
    frame: RectPct,
    ref_x: i64,
    ref_y: i64,
    ref_w: i64,
    ref_h: i64,
    cx: i64,
    cy: i64,
    rels: &HashMap<String, String>,
    media: &HashMap<String, String>,
    slide: &mut Slide,
    lyrics_only: bool,
) {
    for child in node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "pic" if !lyrics_only => {
                if let Some(p) = parse_picture_mapped(child, frame, ref_x, ref_y, ref_w, ref_h, rels, media) {
                    slide.pictures.push(p);
                }
            }
            "sp" => {
                let tb = parse_text_box_mapped(child, frame, ref_x, ref_y, ref_w, ref_h, cy)
                    .or_else(|| {
                        // 母版占位符可能省略 xfrm，歌词仍需保留歌手、标题和正文。
                        if !lyrics_only { return None; }
                        let ph = child.descendants().find(|n| n.has_tag_name("ph"))?;
                        let top = match ph.attribute("type") {
                            Some("title" | "ctrTitle") => 0.0,
                            Some("dt" | "sldNum" | "ftr") => return None,
                            _ => 100.0,
                        };
                        read_text_body(child, (0.0, top, 100.0, 100.0), cy)
                    });
                if let Some(tb) = tb {
                    slide.text_boxes.push(tb);
                }
            }
            "grpSp" => {
                if let Some((gf, gx, gy, gw, gh)) = read_grp_xfrm(child, frame, cx, cy) {
                    collect_sp_tree(child, gf, gx, gy, gw, gh, cx, cy, rels, media, slide, lyrics_only);
                } else {
                    collect_sp_tree(child, frame, ref_x, ref_y, ref_w, ref_h, cx, cy, rels, media, slide, lyrics_only);
                }
            }
            _ => {}
        }
    }
}

fn parse_slide_xml(
    xml: &str,
    cx: i64,
    cy: i64,
    rels: &HashMap<String, String>,
    media: &HashMap<String, String>,
    theme: &HashMap<String, String>,
    fallback_bg: (Option<String>, Option<String>),
) -> Slide {
    let mut slide = Slide {
        index: 0,
        background: None,
        bg_color: None,
        text_boxes: Vec::new(),
        pictures: Vec::new(),
        raster: None,
    };

    let doc = match roxmltree::Document::parse(xml) {
        Ok(d) => d,
        Err(_) => return slide,
    };
    let root = doc.root_element();

    let (bg_img, bg_color) = read_background(root, cx, cy, rels, media, theme);
    slide.background = bg_img.or(fallback_bg.0);
    slide.bg_color = bg_color.or(fallback_bg.1).or_else(|| Some("#FFFFFF".into()));

    if let Some(sp_tree) = root.descendants().find(|n| n.tag_name().name() == "spTree") {
        collect_sp_tree(sp_tree, RectPct::full(), 0, 0, cx, cy, cx, cy, rels, media, &mut slide, false);
    } else {
        // 兜底：无 spTree 时走扁平扫描
        for pic in root.descendants().filter(|n| n.tag_name().name() == "pic") {
            if let Some(p) = parse_picture_mapped(pic, RectPct::full(), 0, 0, cx, cy, rels, media) {
                slide.pictures.push(p);
            }
        }
        for sp in root.descendants().filter(|n| n.tag_name().name() == "sp") {
            if let Some(tb) = parse_text_box_mapped(sp, RectPct::full(), 0, 0, cx, cy, cy) {
                slide.text_boxes.push(tb);
            }
        }
    }

    slide
}

/// 从版式/母版 XML 取背景（作为幻灯片回退）
fn background_from_xml(
    xml: &str,
    cx: i64,
    cy: i64,
    rels: &HashMap<String, String>,
    media: &HashMap<String, String>,
    theme: &HashMap<String, String>,
) -> (Option<String>, Option<String>) {
    let Ok(doc) = roxmltree::Document::parse(xml) else {
        return (None, None);
    };
    read_background(doc.root_element(), cx, cy, rels, media, theme)
}

/// 解析 pptx；放到阻塞线程池执行，避免大文件卡住主线程（窗口/输出无响应）
/// 前端按路径缓存结果，后端不再常驻一份含 base64 图片的副本
#[tauri::command]
pub async fn parse_pptx(app: AppHandle, path: String, lyrics_only: Option<bool>, phase: Option<String>, output_size: Option<[u32; 2]>) -> Result<PptxDoc, String> {
    let cache_root = app.path().app_cache_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if lyrics_only.unwrap_or(false) { parse_lyrics_file(path) }
        else {
            match phase.as_deref() {
                Some("preview") => parse_deck_progress(path, cache_root, DeckMode::Preview, None, output_size),
                Some("rasters") => {
                    use tauri::Emitter;
                    let report = |index: usize, file: &Path| {
                        let _ = app.emit_to("main", "ppt:page-ready", (&path, index, file));
                    };
                    parse_deck_progress(path.clone(), cache_root, DeckMode::Rasters, Some(&report), output_size)
                },
                _ => parse_pptx_blocking(path, cache_root),
            }
        }
    })
        .await
        .map_err(|e| e.to_string())?
}

#[path = "ppt_legacy_text.rs"]
mod legacy_text;

fn parse_lyrics_file(path: String) -> Result<PptxDoc, String> {
    let file = Path::new(&path);
    if is_ole_ppt(&file_magic(file)?) {
        return legacy_text::read(file).ok_or_else(|| "旧版 PPT 需要转换".to_string());
    }
    parse_deck(path, None, DeckMode::Lyrics)
}

fn parse_pptx_blocking(path: String, cache_root: Option<PathBuf>) -> Result<PptxDoc, String> {
    parse_deck(path, cache_root, DeckMode::Full)
}

#[derive(PartialEq)]
enum DeckMode { Full, Lyrics, Preview, Rasters }

fn parse_deck(path: String, cache_root: Option<PathBuf>, mode: DeckMode) -> Result<PptxDoc, String> {
    parse_deck_progress(path, cache_root, mode, None, None)
}

type PageReady<'a> = Option<&'a dyn Fn(usize, &Path)>;

fn parse_deck_progress(path: String, cache_root: Option<PathBuf>, mode: DeckMode, progress: PageReady<'_>, output_size: Option<[u32; 2]>) -> Result<PptxDoc, String> {
    let canon = fs::canonicalize(&path).ok();
    let dir = cache_root
        .as_ref()
        .zip(canon.as_ref())
        .and_then(|(root, c)| media_dir(root, c));
    let file = fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;

    // 幻灯片尺寸
    let pres_xml = String::from_utf8_lossy(
        &read_zip_entry(&mut archive, "ppt/presentation.xml")
            .ok_or("无效的 pptx：缺少 presentation.xml")?,
    )
    .to_string();
    let pres_doc = roxmltree::Document::parse(&pres_xml).map_err(|e| e.to_string())?;
    // 缺省 16:9（部分导出工具会省略 sldSz）
    let (cx, cy) = pres_doc
        .descendants()
        .find(|n| n.tag_name().name() == "sldSz")
        .map(|sld_sz| {
            let cx: i64 = sld_sz
                .attribute("cx")
                .unwrap_or("12192000")
                .parse()
                .unwrap_or(12192000);
            let cy: i64 = sld_sz
                .attribute("cy")
                .unwrap_or("6858000")
                .parse()
                .unwrap_or(6858000);
            (cx, cy)
        })
        .unwrap_or((12_192_000, 6_858_000));

    // 幻灯片顺序
    let rels_xml = String::from_utf8_lossy(
        &read_zip_entry(&mut archive, "ppt/_rels/presentation.xml.rels")
            .ok_or("无效的 pptx：缺少 rels")?,
    )
    .to_string();
    let pres_rels = parse_rels(&rels_xml);
    let mut slide_targets: Vec<String> = Vec::new();
    for sid in pres_doc
        .descendants()
        .filter(|n| n.tag_name().name() == "sldId")
    {
        if let Some(rid) = attr_r(sid, "id") {
            if let Some(t) = pres_rels.get(rid) {
                let t = t.trim_start_matches('/');
                slide_targets.push(if t.starts_with("ppt/") {
                    t.to_string()
                } else {
                    format!("ppt/{}", t)
                });
            }
        }
    }
    if slide_targets.is_empty() {
        // 兜底：按文件名排序
        let mut names: Vec<String> = (0..archive.len())
            .filter_map(|i| archive.by_index(i).ok().map(|f| f.name().to_string()))
            .filter(|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"))
            .collect();
        names.sort_by_key(|n| {
            n.trim_end_matches(".xml")
                .trim_start_matches("ppt/slides/slide")
                .parse::<usize>()
                .unwrap_or(0)
        });
        slide_targets = names;
    }

    // 后台仅返回原稿图路径，不重复解压图片和解析版式。
    if mode == DeckMode::Rasters {
        let mut slides: Vec<_> = (0..slide_targets.len())
            .map(|index| Slide { index, ..Default::default() }).collect();
        #[cfg(windows)]
        if let (Some(root), Some(c)) = (cache_root.as_ref(), canon.as_ref()) {
            attach_slide_rasters(c, root, slide_pixels(cx, cy, output_size), &mut slides, true, progress);
        }
        return Ok(PptxDoc { name: String::new(), slide_width: cx as f64, slide_height: cy as f64, slides });
    }

    // 歌词导入只读文字，避免加载图片或启动 Office 渲染整页。
    if mode == DeckMode::Lyrics {
        let mut slides = Vec::new();
        for (index, target) in slide_targets.iter().enumerate() {
            let bytes = read_zip_entry(&mut archive, target).ok_or_else(|| format!("缺少第 {} 页", index + 1))?;
            let xml = String::from_utf8_lossy(&bytes);
            let doc = roxmltree::Document::parse(&xml).map_err(|e| e.to_string())?;
            let mut slide = Slide { index, ..Default::default() };
            if let Some(tree) = doc.descendants().find(|n| n.has_tag_name("spTree")) {
                let empty = HashMap::new();
                collect_sp_tree(tree, RectPct::full(), 0, 0, cx, cy, cx, cy, &empty, &empty, &mut slide, true);
            }
            slides.push(slide);
        }
        return Ok(PptxDoc {
            name: Path::new(&path).file_stem().unwrap_or_default().to_string_lossy().into_owned(),
            slide_width: cx as f64, slide_height: cy as f64, slides,
        });
    }

    // 收集可渲染图片媒体：跳过内嵌视频/音频（几百 MB 的 .mp4/.wav 解析器不渲染，避免无界读入内存 OOM）
    const MAX_PPTX_IMAGE_BYTES: u64 = 40 * 1024 * 1024;
    let mut media: HashMap<String, String> = HashMap::new();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        if name.starts_with("ppt/media/") && is_renderable_pptx_image(&name) && entry.size() <= MAX_PPTX_IMAGE_BYTES {
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            let short = name.rsplit('/').next().unwrap_or(&name).to_string();
            let src = media_src(dir.as_deref(), &buf, &short);
            media.insert(short, src);
        }
    }

    // 主题色（绿幕常挂在主题 / 版式上）
    let theme = read_zip_entry(&mut archive, "ppt/theme/theme1.xml")
        .map(|b| parse_theme_colors(&String::from_utf8_lossy(&b)))
        .unwrap_or_default();

    let file_name = PathBuf::from(&path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    let mut slides = Vec::new();
    // 版式 / 母版的背景解析结果按路径缓存：100 页同版式的 deck 只解析一次，
    // 而不是每页重复读 zip + 建 XML DOM
    let mut layout_bg_cache: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    let mut master_bg_cache: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    for (idx, target) in slide_targets.iter().enumerate() {
        let xml_bytes = match read_zip_entry(&mut archive, target) {
            Some(b) => b,
            None => continue,
        };
        let xml = String::from_utf8_lossy(&xml_bytes);

        // 该 slide 的 rels
        let rel_path = format!(
            "ppt/slides/_rels/{}.rels",
            target.rsplit('/').next().unwrap_or("")
        );
        let rels = read_zip_entry(&mut archive, &rel_path)
            .map(|b| parse_rels(&String::from_utf8_lossy(&b)))
            .unwrap_or_default();

        // 版式 → 母版背景回退
        let mut fallback_bg = (None, None);
        if let Some(layout_rel) = rels.values().find(|t| {
            let t = t.to_ascii_lowercase();
            t.contains("slidelayout")
        }) {
            let layout_path = join_ppt_path(target, layout_rel);
            fallback_bg = match layout_bg_cache.get(&layout_path) {
                Some(cached) => cached.clone(),
                None => {
                    let computed = (|| {
                        let Some(layout_xml) = read_zip_entry(&mut archive, &layout_path) else {
                            return (None, None);
                        };
                        let layout_rels_path = format!(
                            "{}/_rels/{}.rels",
                            layout_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("ppt/slideLayouts"),
                            layout_path.rsplit('/').next().unwrap_or("")
                        );
                        let layout_rels = read_zip_entry(&mut archive, &layout_rels_path)
                            .map(|b| parse_rels(&String::from_utf8_lossy(&b)))
                            .unwrap_or_default();
                        let bg = background_from_xml(
                            &String::from_utf8_lossy(&layout_xml),
                            cx,
                            cy,
                            &layout_rels,
                            &media,
                            &theme,
                        );
                        if bg.0.is_none() && bg.1.is_none() {
                            if let Some(master_rel) = layout_rels.values().find(|t| {
                                t.to_ascii_lowercase().contains("slidemaster")
                            }) {
                                let master_path = join_ppt_path(&layout_path, master_rel);
                                let mb = match master_bg_cache.get(&master_path) {
                                    Some(cached) => return cached.clone(),
                                    None => read_zip_entry(&mut archive, &master_path),
                                };
                                if let Some(master_xml) = mb {
                                    let master_rels_path = format!(
                                        "{}/_rels/{}.rels",
                                        master_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("ppt/slideMasters"),
                                        master_path.rsplit('/').next().unwrap_or("")
                                    );
                                    let master_rels = read_zip_entry(&mut archive, &master_rels_path)
                                        .map(|b| parse_rels(&String::from_utf8_lossy(&b)))
                                        .unwrap_or_default();
                                    let mbg = background_from_xml(
                                        &String::from_utf8_lossy(&master_xml),
                                        cx,
                                        cy,
                                        &master_rels,
                                        &media,
                                        &theme,
                                    );
                                    master_bg_cache.insert(master_path, mbg.clone());
                                    return mbg;
                                }
                            }
                        }
                        bg
                    })();
                    layout_bg_cache.insert(layout_path.clone(), computed.clone());
                    computed
                }
            };
        }

        let mut s = parse_slide_xml(&xml, cx, cy, &rels, &media, &theme, fallback_bg);
        s.index = idx;
        slides.push(s);
    }

    // 有 PowerPoint 时导出整页位图，保证舞台上看到的样式与原稿一致
    #[cfg(windows)]
    if let (Some(root), Some(c)) = (cache_root.as_ref(), canon.as_ref()) {
        attach_slide_rasters(c, root, slide_pixels(cx, cy, output_size), &mut slides, mode == DeckMode::Full, None);
    }

    let doc = PptxDoc {
        name: file_name,
        slide_width: cx as f64,
        slide_height: cy as f64,
        slides,
    };
    Ok(doc)
}

/// 读取已缓存的整页 PNG；缺页 / 空文件则视为无效
fn load_raster_cache(dir: &Path, n: usize) -> Option<Vec<String>> {
    if n == 0 {
        return None;
    }
    let mut out = Vec::with_capacity(n);
    for i in 1..=n {
        let p = dir.join(format!("slide-{i}.png"));
        let ok = p.is_file() && p.metadata().map(|m| m.len() > 64).unwrap_or(false);
        if !ok {
            return None;
        }
        out.push(p.to_string_lossy().into_owned());
    }
    Some(out)
}

/// Windows canonicalize 会带 `\\?\` 前缀，PowerPoint/WPS COM 打不开这种路径
fn path_for_office(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    let trimmed = s
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| s.strip_prefix(r"\\?\").map(|rest| rest.to_string()))
        .unwrap_or_else(|| s.to_string());
    PathBuf::from(trimmed)
}

// 延用普通屏的导出宽度。高分屏按等比适配所需像素导出，竖版和超宽稿也限制长边和总像素。
#[cfg(any(windows, test))]
fn slide_pixels(cx: i64, cy: i64, output: Option<[u32; 2]>) -> (u32, u32) {
    let ratio = if cx > 0 && cy > 0 { cx as f64 / cy as f64 } else { 16.0 / 9.0 };
    let [width, height] = output.unwrap_or([1920, 1080]);
    let w = (width as f64).min(height as f64 * ratio).max(1920.0)
        .min(3840.0).min(3840.0 * ratio).min((3840.0 * 2160.0 * ratio).sqrt());
    (w.round().max(1.0) as u32, (w / ratio).round().max(1.0) as u32)
}

#[cfg(windows)]
fn attach_slide_rasters(canon: &Path, cache_root: &Path, pixels: (u32, u32), slides: &mut [Slide], allow_export: bool, progress: PageReady<'_>) {
    let n = slides.len();
    if n == 0 {
        return;
    }
    let Some(dir) = media_dir(cache_root, canon) else {
        return;
    };
    // 位图单独放子目录；版本号升高以丢掉旧失败缓存
    let (w, h) = pixels;
    let raster_dir = if w == 1920 { dir.join("raster-v3") }
        else { dir.join(format!("raster-v4-{w}x{h}")) };
    if let Some(paths) = load_raster_cache(&raster_dir, n) {
        for (i, p) in paths.into_iter().enumerate() {
            if let Some(s) = slides.get_mut(i) {
                s.raster = Some(p);
            }
        }
        return;
    }
    if !allow_export { return; }
    // 若同一份文件之前导出失败过，记录 .skip 避免每次启动反复拉起 PowerPoint/WPS
    let skip_marker = raster_dir.join(".skip");
    let src_sig = fs::metadata(canon)
        .ok()
        .map(|m| {
            let mt = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{}:{mt}", m.len())
        })
        .unwrap_or_default();
    if !src_sig.is_empty() {
        if let Ok(prev) = fs::read_to_string(&skip_marker) {
            if prev.trim() == src_sig {
                return;
            }
        }
    }
    let office_src = path_for_office(canon);
    match export_slides_with_powerpoint(&office_src, &raster_dir, n, pixels, progress) {
        Ok(paths) => {
            let _ = fs::remove_file(&skip_marker);
            for (i, p) in paths.into_iter().enumerate() {
                if let Some(s) = slides.get_mut(i) {
                    s.raster = Some(p);
                }
            }
        }
        Err(e) => {
            if !src_sig.is_empty() {
                let _ = fs::create_dir_all(&raster_dir);
                let _ = fs::write(&skip_marker, &src_sig);
            }
            eprintln!("[pptx] 整页导出跳过（将用近似 HTML 渲染）：{e}");
        }
    }
}

/// 启动隐藏的 powershell（无黑框 CMD）
#[cfg(windows)]
fn spawn_hidden_powershell(
    script_path: &Path,
    envs: &[(&str, &std::ffi::OsStr)],
) -> Result<std::process::Child, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script_path.to_string_lossy().as_ref(),
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .creation_flags(CREATE_NO_WINDOW);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.spawn()
        .map_err(|e| format!("无法启动 PowerShell：{e}"))
}

/// 超时杀掉 PowerShell 时，一并清理脚本自身拉起的孤儿 PowerPoint/WPS 进程（不碰用户原本开着的实例）
#[cfg(windows)]
fn cleanup_com_pid(pid_file: &Path) {
    if let Ok(raw) = fs::read_to_string(pid_file) {
        if let Ok(pid) = raw.trim().parse::<u32>() {
            if pid > 0 {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                let _ = std::process::Command::new("taskkill")
                    .args(["/F", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .status();
            }
        }
    }
    let _ = fs::remove_file(pid_file);
}

/// 用本机 PowerPoint（或 WPS）把每页导出为 PNG，保留原稿视觉样式
#[cfg(windows)]
fn export_slides_with_powerpoint(
    src: &Path,
    out_dir: &Path,
    expected: usize,
    pixels: (u32, u32),
    progress: PageReady<'_>,
) -> Result<Vec<String>, String> {
    use std::time::{Duration, Instant};

    // 串行化 PowerPoint/WPS COM 导出，避免多份 PPT 并发解析互相覆盖脚本/强关对方 COM 实例
    let _com_guard = COM_EXPORT_LOCK.lock();

    // 排队期间其它请求可能已完成同一文稿，不能删掉正在投屏的缓存。
    if let Some(paths) = load_raster_cache(out_dir, expected) {
        return Ok(paths);
    }
    fs::create_dir_all(out_dir).map_err(|e| format!("创建导出目录失败：{e}"))?;
    // 清掉半成品，避免旧碎片混进新缓存
    for i in 1..=expected {
        let p = out_dir.join(format!("slide-{i}.png"));
        let _ = fs::remove_file(&p);
    }

    let (w, h) = pixels;

    let script_path = out_dir.join("_export_slides.ps1");
    let pid_file = out_dir.join("_com.pid");
    let _ = fs::remove_file(&pid_file);
    // 脚本里不写中文路径：中文 Windows 下 .ps1 默认按系统 ANSI 读，UTF-8 路径会乱码导致 Open 失败。
    // 路径一律走环境变量（Unicode），脚本本身保持纯 ASCII。
    // 注意：若用户本机已打开 PowerPoint/WPS，不调用 $ppt.Quit()、不强改 Visible，避免误关讲员演示文稿！
    let script = format!(
        r#"$ErrorActionPreference = 'Stop'
$src = $env:SP_PPT_SRC
$dir = $env:SP_PPT_DIR
$pidFile = $env:SP_PPT_PID
$w = {w}
$h = {h}
$expected = {expected}
if ([string]::IsNullOrWhiteSpace($src)) {{ throw 'SP_PPT_SRC empty' }}
if ([string]::IsNullOrWhiteSpace($dir)) {{ throw 'SP_PPT_DIR empty' }}
if (-not (Test-Path -LiteralPath $src)) {{ throw ("missing pptx: " + $src) }}
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$beforePids = @(Get-Process -Name POWERPNT,wpp,kwpp -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$kind = 'ppt'
$ppt = $null
try {{ $ppt = New-Object -ComObject PowerPoint.Application; $kind = 'ppt' }} catch {{
  try {{ $ppt = New-Object -ComObject Kwpp.Application; $kind = 'wps' }} catch {{
    throw 'PowerPoint/WPS not installed'
  }}
}}
$hadExisting = $false
try {{ if ($ppt.Presentations.Count -gt 0) {{ $hadExisting = $true }} }} catch {{ }}
$afterPids = @(Get-Process -Name POWERPNT,wpp,kwpp -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$ownPid = $afterPids | Where-Object {{ $beforePids -notcontains $_ }} | Select-Object -First 1
if ($ownPid -and $pidFile) {{
  try {{ Set-Content -LiteralPath $pidFile -Value $ownPid -Encoding ASCII }} catch {{ }}
}}
try {{
  if (-not $hadExisting) {{
    try {{ $ppt.DisplayAlerts = 1 }} catch {{ }}
    if ($kind -eq 'wps') {{
      try {{ $ppt.Visible = $false }} catch {{ try {{ $ppt.Visible = 0 }} catch {{ }} }}
    }} else {{
      # PowerPoint COM 新建实例默认在后台隐藏；切勿在 catch 里设为 Visible = 1，否则会闪现 PPT 窗口
      # 直接用 Presentations.Open(..., WithWindow=$false) 静默导出
      try {{ $ppt.WindowState = 2 }} catch {{ }}
    }}
  }}
  $pres = $ppt.Presentations.Open($src, $true, $false, $false)
  try {{
    $count = [int]$pres.Slides.Count
    if ($count -le 0) {{ throw 'no slides' }}
    $n = [Math]::Min($count, $expected)
    for ($i = 1; $i -le $n; $i++) {{
      $out = Join-Path $dir ("pending-$i.png")
      if (Test-Path -LiteralPath $out) {{ Remove-Item -LiteralPath $out -Force }}
      $pres.Slides.Item($i).Export($out, 'PNG', $w, $h)
      if (-not [IO.File]::Exists($out)) {{ Start-Sleep -Milliseconds 40 }}
      if (-not (Test-Path -LiteralPath $out)) {{
        $alt = Get-ChildItem -LiteralPath $dir -Filter ("pending-$i.*") -ErrorAction SilentlyContinue |
          Where-Object {{ $_.Extension -match '^\.png$' }} |
          Select-Object -First 1
        if ($alt) {{ Rename-Item -LiteralPath $alt.FullName -NewName ("pending-$i.png") -Force }}
      }}
      if (-not (Test-Path -LiteralPath $out)) {{ throw ("export failed slide " + $i) }}
      [IO.File]::Move($out, (Join-Path $dir ("slide-$i.png")))
    }}
  }} finally {{
    $pres.Close()
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($pres)
  }}
}} finally {{
  if (-not $hadExisting) {{
    try {{ $ppt.Quit() }} catch {{ }}
  }}
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ppt)
  [GC]::Collect()
}}
"#
    );
    fs::write(&script_path, script).map_err(|e| format!("写导出脚本失败：{e}"))?;

    let mut child = spawn_hidden_powershell(
        &script_path,
        &[
            ("SP_PPT_SRC", src.as_os_str()),
            ("SP_PPT_DIR", out_dir.as_os_str()),
            ("SP_PPT_PID", pid_file.as_os_str()),
        ],
    )?;
    let drain_out = spawn_pipe_drain(child.stdout.take());
    let drain_err = spawn_pipe_drain(child.stderr.take());
    // 页数多时给足时间：打开文稿较慢，每页再留余量
    let timeout = Duration::from_secs((120 + expected as u64 * 5).min(900));
    let deadline = Instant::now() + timeout;
    // Office 导出完成后才原子改名，预读不会拿到正在写入的 PNG。
    let mut published = 0;
    let waited = loop {
        if let Some(report) = progress {
            while published < expected {
                let file = out_dir.join(format!("slide-{}.png", published + 1));
                if !file.metadata().is_ok_and(|m| m.len() > 64) {
                    break;
                }
                report(published, &file);
                published += 1;
            }
        }
        match child.try_wait() {
            Ok(Some(st)) => break Ok(Some(st)),
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                cleanup_com_pid(&pid_file);
                break Ok(None);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(e) => break Err(e.to_string()),
        }
    };
    let status = match waited {
        Ok(Some(st)) => st,
        Ok(None) => {
            let _ = fs::remove_file(&script_path);
            let _ = fs::remove_file(&pid_file);
            return Err("幻灯片导出超时（PowerPoint 可能弹窗占用）".into());
        }
        Err(e) => {
            let _ = fs::remove_file(&script_path);
            let _ = fs::remove_file(&pid_file);
            return Err(format!("等待导出失败：{e}"));
        }
    };
    let out = std::process::Output {
        status,
        stdout: drain_out.join().unwrap_or_default(),
        stderr: drain_err.join().unwrap_or_default(),
    };
    let _ = fs::remove_file(&script_path);
    let _ = fs::remove_file(&pid_file);
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let detail = format!("{err}{stdout}").trim().to_string();
        return Err(if detail.is_empty() {
            "幻灯片导出失败".into()
        } else {
            format!("幻灯片导出失败：{detail}")
        });
    }
    load_raster_cache(out_dir, expected).ok_or_else(|| "导出后未找到完整 PNG".to_string())
}

/// 读文件头：OOXML（pptx）以 PK 开头，旧版二进制 ppt 是 OLE（D0 CF 11 E0）
fn file_magic(path: &Path) -> Result<[u8; 8], String> {
  let mut f = fs::File::open(path).map_err(|e| format!("打不开文件：{e}"))?;
  let mut magic = [0u8; 8];
  f.read_exact(&mut magic).map_err(|e| format!("读取文件失败：{e}"))?;
  Ok(magic)
}

fn is_ooxml(magic: &[u8]) -> bool {
  magic.starts_with(b"PK")
}

fn is_ole_ppt(magic: &[u8]) -> bool {
  magic.starts_with(&[0xD0, 0xCF, 0x11, 0xE0])
}

/// 把旧版 .ppt 转成可解析的 .pptx 路径；已经是 pptx 则原样返回。
/// Windows 上用本机已安装的 PowerPoint 做转换；没有 PowerPoint 时请先另存为 pptx。
#[tauri::command]
pub async fn ensure_pptx(app: AppHandle, path: String) -> Result<String, String> {
  let path = path.trim().trim_matches('"').to_string();
  if path.is_empty() {
    return Err("没有选择文件".into());
  }
  let src = PathBuf::from(&path);
  if !src.is_file() {
    return Err(format!("找不到文件：{path}"));
  }
  let magic = file_magic(&src)?;
  if is_ooxml(&magic) {
    return Ok(path);
  }
  if !is_ole_ppt(&magic) {
    return Err("不是 PowerPoint 文件（需要 .ppt 或 .pptx）".into());
  }
  #[cfg(not(windows))]
  {
    let _ = app;
    return Err("旧版 .ppt 需要先用 PowerPoint / WPS 另存为 .pptx 再导入".into());
  }
  #[cfg(windows)]
  {
    let cache = app
      .path()
      .app_cache_dir()
      .map_err(|e| e.to_string())?
      .join("ppt-convert");
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    // 同一份 ppt（路径+修改时间+大小）只转一次
    let meta = fs::metadata(&src).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    h.update(src.to_string_lossy().as_bytes());
    if let Ok(t) = meta.modified() {
      if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
        h.update(d.as_secs().to_le_bytes());
      }
    }
    h.update(meta.len().to_le_bytes());
    let key = format!("{:x}", h.finalize());
    let dst = cache.join(format!("{}.pptx", &key[..16]));
    if dst.is_file() && dst.metadata().map(|m| m.len() > 0).unwrap_or(false) {
      return Ok(dst.to_string_lossy().into_owned());
    }
    let dst2 = dst.clone();
    tauri::async_runtime::spawn_blocking(move || convert_ppt_with_powerpoint(&src, &dst2))
      .await
      .map_err(|e| e.to_string())??;
    Ok(dst.to_string_lossy().into_owned())
  }
}

#[cfg(windows)]
fn convert_ppt_with_powerpoint(src: &Path, dst: &Path) -> Result<(), String> {
  use std::time::{Duration, Instant};
  // 路径走环境变量，避免中文乱码；powershell 无窗口启动
  let script_path = dst.with_extension("ps1");
  let pid_file = dst.with_extension("com.pid");
  let _ = fs::remove_file(&pid_file);
  let script = r#"$ErrorActionPreference = 'Stop'
$src = $env:SP_PPT_SRC
$dst = $env:SP_PPT_DST
$pidFile = $env:SP_PPT_PID
if (-not (Test-Path -LiteralPath $src)) { throw ("missing: " + $src) }
$beforePids = @(Get-Process -Name POWERPNT,wpp,kwpp -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$ppt = $null
$kind = 'ppt'
try { $ppt = New-Object -ComObject PowerPoint.Application; $kind = 'ppt' } catch {
  try { $ppt = New-Object -ComObject Kwpp.Application; $kind = 'wps' } catch {
    throw 'PowerPoint/WPS not installed'
  }
}
$hadExisting = $false
try { if ($ppt.Presentations.Count -gt 0) { $hadExisting = $true } } catch { }
$afterPids = @(Get-Process -Name POWERPNT,wpp,kwpp -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$ownPid = $afterPids | Where-Object { $beforePids -notcontains $_ } | Select-Object -First 1
if ($ownPid -and $pidFile) {
  try { Set-Content -LiteralPath $pidFile -Value $ownPid -Encoding ASCII } catch { }
}
try {
  if (-not $hadExisting) {
    try { $ppt.DisplayAlerts = 1 } catch { }
    if ($kind -eq 'wps') {
      try { $ppt.Visible = $false } catch { try { $ppt.Visible = 0 } catch { } }
    } else {
      # PowerPoint COM 新建实例默认后台隐藏，切勿设 Visible = 1 避免闪现窗口
      try { $ppt.WindowState = 2 } catch { }
    }
  }
  $pres = $ppt.Presentations.Open($src, $true, $false, $false)
  try {
    if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
    $pres.SaveAs($dst, 24) # ppSaveAsOpenXMLPresentation
  } finally {
    $pres.Close()
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($pres)
  }
} finally {
  if (-not $hadExisting) {
    try { $ppt.Quit() } catch { }
  }
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ppt)
  [GC]::Collect()
}
if (-not (Test-Path -LiteralPath $dst)) { throw 'convert produced no pptx' }
"#;
  fs::write(&script_path, script).map_err(|e| format!("写转换脚本失败：{e}"))?;
  let office_src = path_for_office(src);
  let mut child = spawn_hidden_powershell(
    &script_path,
    &[
      ("SP_PPT_SRC", office_src.as_os_str()),
      ("SP_PPT_DST", dst.as_os_str()),
      ("SP_PPT_PID", pid_file.as_os_str()),
    ],
  )?;
  // 输出独立排空：子进程写满管道缓冲区会把自己卡死，等进程退出后再收集
  let drain_out = spawn_pipe_drain(child.stdout.take());
  let drain_err = spawn_pipe_drain(child.stderr.take());
  // PowerPoint 弹修复 / 激活 / 崩溃对话框时会永不返回：限时杀掉，不能把导入永久挂住
  const CONVERT_TIMEOUT: Duration = Duration::from_secs(120);
  let deadline = Instant::now() + CONVERT_TIMEOUT;
  let waited = loop {
    match child.try_wait() {
      Ok(Some(st)) => break Ok(Some(st)),
      Ok(None) if Instant::now() >= deadline => {
        let _ = child.kill();
        let _ = child.wait();
        cleanup_com_pid(&pid_file);
        break Ok(None);
      }
      Ok(None) => std::thread::sleep(Duration::from_millis(200)),
      Err(e) => break Err(e.to_string()),
    }
  };
  let status = match waited {
    Ok(Some(st)) => st,
    Ok(None) => {
      let _ = fs::remove_file(&script_path);
      let _ = fs::remove_file(&pid_file);
      return Err("旧版 .ppt 转换超时（PowerPoint 可能弹出了对话框占住了转换，请处理后重试）".into());
    }
    Err(e) => {
      let _ = fs::remove_file(&script_path);
      let _ = fs::remove_file(&pid_file);
      return Err(format!("等待 PowerPoint 转换失败：{e}"));
    }
  };
  let out = std::process::Output {
    status,
    stdout: drain_out.join().unwrap_or_default(),
    stderr: drain_err.join().unwrap_or_default(),
  };
  let _ = fs::remove_file(&script_path);
  let _ = fs::remove_file(&pid_file);
  if !out.status.success() {
    let err = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let detail = format!("{err}{stdout}").trim().to_string();
    if detail.to_ascii_lowercase().contains("powerpoint.application")
      || detail.contains("80040154")
      || detail.contains("COM")
    {
      return Err("本机没有安装 Microsoft PowerPoint，无法直接导入旧版 .ppt。请用 PowerPoint / WPS 另存为 .pptx 后再导入".into());
    }
    return Err(if detail.is_empty() {
      "旧版 .ppt 转换失败".into()
    } else {
      format!("旧版 .ppt 转换失败：{detail}")
    });
  }
  if !dst.is_file() {
    return Err("转换后没有生成 pptx 文件".into());
  }
  Ok(())
}

/// 排空子进程管道（避免写满缓冲区把子进程卡死）；进程退出（含 kill）后自然结束
#[cfg(windows)]
fn spawn_pipe_drain<R: std::io::Read + Send + 'static>(
  pipe: Option<R>,
) -> std::thread::JoinHandle<Vec<u8>> {
  std::thread::spawn(move || {
    let mut buf = Vec::new();
    if let Some(mut p) = pipe {
      let _ = p.read_to_end(&mut buf);
    }
    buf
  })
}

#[cfg(test)]
mod lyrics_import_tests {
  use super::*;

  #[test]
  fn raster_follows_display_and_preserves_aspect() {
    assert_eq!(slide_pixels(16, 9, None), (1920, 1080));
    assert_eq!(slide_pixels(16, 9, Some([2560,1440])), (2560,1440));
    assert_eq!(slide_pixels(16, 9, Some([3840,2160])), (3840,2160));
    assert_eq!(slide_pixels(4, 3, Some([3840,2160])), (2880,2160));
    assert_eq!(slide_pixels(9, 16, Some([2160,3840])), (2160,3840));
    assert_eq!(slide_pixels(16, 9, Some([7680,4320])), (3840,2160));
  }

  #[test]
  #[ignore = "通过 SP_PPT_BENCH 指定本地 PPTX，使用独立缓存测量首次预览"]
  fn preview_without_office() {
    let path = std::env::var("SP_PPT_BENCH").unwrap();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/ppt-preview-bench")
      .join(std::process::id().to_string());
    let start = std::time::Instant::now();
    let doc = parse_deck(path, Some(root), DeckMode::Preview).unwrap();
    eprintln!("PPTX preview: {} slides in {:?}", doc.slides.len(), start.elapsed());
    assert!(!doc.slides.is_empty());
    assert!(doc.slides.iter().all(|s| s.raster.is_none()));
  }

  #[cfg(windows)]
  #[test]
  #[ignore = "通过 SP_PPT_BENCH 指定受信任的本地 PPTX，实测 Office 导出首屏和整份文稿"]
  fn progressive_office_export() {
    let path = std::env::var("SP_PPT_BENCH").unwrap();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/ppt-office-bench")
      .join(std::process::id().to_string());
    let start = std::time::Instant::now();
    let preview = parse_deck(path.clone(), Some(root.clone()), DeckMode::Preview).unwrap();
    let count = preview.slides.len();
    assert!(count > 0);
    eprintln!("Preview: {count} slides in {:?}", start.elapsed());
    let pages = std::cell::Cell::new(0);
    let report = |index: usize, file: &Path| {
      assert_eq!(pages.get(), index);
      assert!(file.is_file());
      if index == 0 { eprintln!("First page: {:?}", start.elapsed()); }
      pages.set(index + 1);
    };
    let full = parse_deck_progress(path, Some(root), DeckMode::Rasters, Some(&report), Some([3840,2160])).unwrap();
    eprintln!("All pages: {:?}, published: {}", start.elapsed(), pages.get());
    assert_eq!(count, full.slides.len());
    assert!(full.slides.iter().all(|s| s.raster.is_some()));
    let expected = slide_pixels(full.slide_width as i64, full.slide_height as i64, Some([3840,2160]));
    for slide in &full.slides {
      let png = fs::read(slide.raster.as_ref().unwrap()).unwrap();
      assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
      assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), expected.0);
      assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), expected.1);
    }
    assert!(pages.get() > 0);
  }

  fn slide_plain(s: &Slide) -> Vec<String> {
    let mut boxes = s.text_boxes.clone();
    boxes.sort_by(|a, b| a.y.partial_cmp(&b.y).unwrap().then(a.x.partial_cmp(&b.x).unwrap()));
    let mut lines = Vec::new();
    for b in boxes {
      for ln in b.lines {
        let t = ln.text.replace('\u{000b}', "\n");
        for part in t.split('\n') {
          let p = part.trim();
          if !p.is_empty() {
            lines.push(p.to_string());
          }
        }
      }
    }
    lines
  }

  #[test]
  fn parse_worship_pptx_title_and_lyric_slides() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tmp-worship.pptx");
    if !path.is_file() {
      eprintln!("skip: tmp-worship.pptx missing");
      return;
    }
    let doc = parse_pptx_blocking(path.to_string_lossy().into_owned(), None).expect("parse");
    assert_eq!(doc.slides.len(), 35);
    let s1 = slide_plain(&doc.slides[0]);
    assert!(s1.iter().any(|l| l.contains("如鹿切慕溪水")), "{s1:?}");
    assert!(s1.iter().any(|l| l.contains("所属歌手")), "{s1:?}");
    let s2 = slide_plain(&doc.slides[1]);
    assert_eq!(s2.len(), 4, "{s2:?}");
    let titles: Vec<_> = doc
      .slides
      .iter()
      .map(slide_plain)
      .filter(|l| l.iter().any(|x| x.contains("所属歌手")))
      .collect();
    assert_eq!(titles.len(), 4, "{titles:?}");
  }
}

#[test]
#[ignore = "本地敬拜样本目录由 STAGE_WORSHIP_FIXTURES 指定"]
fn inspect_worship_batch() {
    let dir = PathBuf::from(std::env::var_os("STAGE_WORSHIP_FIXTURES").unwrap());
    let out_dir = dir.join("parsed");
    fs::create_dir_all(&out_dir).unwrap();
    for entry in fs::read_dir(dir).unwrap() {
        let file = entry.unwrap().path();
        if !matches!(file.extension().and_then(|e| e.to_str()), Some("ppt" | "pptx")) { continue; }
        let doc = parse_lyrics_file(file.to_string_lossy().into_owned()).expect("parse lyrics");
        assert!(!doc.slides.is_empty());
        println!("{}: {} pages", doc.name, doc.slides.len());
        let out = out_dir.join(file.file_name().unwrap()).with_extension("slides.json");
        fs::write(out, serde_json::to_vec(&doc.slides).unwrap()).unwrap();
    }
}
