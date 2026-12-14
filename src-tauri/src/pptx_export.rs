//! 原生 16:9 敬拜 PPT (.pptx) 生成器（零外部依赖，复用 zip crate 直接输出标准 OpenXML）。
//! 支持：
//! - 封面页（歌名大字 + 词曲/作者副标）
//! - 歌词页（自动按行数/最长行计算字号防溢出；支持普通全屏居中与直播绿幕底部字幕）
//! - 经文页（书卷章节眉题 + 居中经文）
//! 生成的 .pptx 可直接在 PowerPoint / WPS / LibreOffice 与本软件「文稿」模块中打开播放。

use crate::fileio::ApprovedSavePaths;
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{Manager, State};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const SLIDE_W: i64 = 12_192_000; // 13.333 in (16:9 widescreen)
const SLIDE_H: i64 = 6_858_000;  // 7.500 in

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxSlideInput {
    /// "cover" | "lyric" | "scripture"
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub footer: String,
}

fn default_kind() -> String {
    "lyric".into()
}

struct ThemeSpec {
    bg: &'static str,
    fg: &'static str,
    accent: &'static str,
    muted: &'static str,
    is_chroma: bool,
}

fn resolve_theme(name: &str) -> ThemeSpec {
    match name {
        "warm" => ThemeSpec {
            bg: "1B130B",
            fg: "FFF8EC",
            accent: "F0C674",
            muted: "C8B696",
            is_chroma: false,
        },
        "forest" => ThemeSpec {
            bg: "0B1712",
            fg: "F0F8F4",
            accent: "9FD1B2",
            muted: "8BB39A",
            is_chroma: false,
        },
        "chroma" => ThemeSpec {
            bg: "00B140",
            fg: "FFFFFF",
            accent: "FFF1A8",
            muted: "E8FFE8",
            is_chroma: true,
        },
        "light" => ThemeSpec {
            bg: "F6F2E9",
            fg: "1E1A16",
            accent: "8C6B3F",
            muted: "6E6254",
            is_chroma: false,
        },
        _ => ThemeSpec {
            // dark: 深蓝夜空
            bg: "0B1324",
            fg: "FFFFFF",
            accent: "E8C56A",
            muted: "9CB0CC",
            is_chroma: false,
        },
    }
}

fn xml_esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // 剔除非法 XML 控制字符
            c if (c as u32) < 0x20 && !matches!(c, '\t' | '\n' | '\r') => {}
            c => out.push(c),
        }
    }
    out
}

fn calc_lyric_font_sz(lines: &[String], is_chroma: bool) -> u32 {
    let n = lines.len().max(1);
    let max_chars = lines
        .iter()
        .map(|l| {
            l.chars()
                .map(|c| if c.is_ascii() { 1 } else { 2 })
                .sum::<usize>()
        })
        .max()
        .unwrap_or(10);

    // 单位：百磅 (hundredths of a point)，如 4000 = 40pt
    let mut pt: u32 = if is_chroma {
        if n <= 1 {
            42
        } else if n == 2 {
            36
        } else {
            30
        }
    } else if n <= 2 {
        46
    } else if n <= 4 {
        40
    } else if n <= 6 {
        34
    } else {
        28
    };

    // 单行字宽过长时自动缩小避免折行挤爆版面
    if max_chars > 42 {
        pt = pt.min(26);
    } else if max_chars > 34 {
        pt = pt.min(32);
    } else if max_chars > 26 {
        pt = pt.min(36);
    }
    pt * 100
}

fn build_text_shape(
    id: u32,
    name: &str,
    x: i64,
    y: i64,
    cx: i64,
    cy: i64,
    anchor: &str,
    paragraphs_xml: &str,
) -> String {
    format!(
        r#"<p:sp>
  <p:nvSpPr>
    <p:cNvPr id="{id}" name="{name}"/>
    <p:cNvSpPr txBox="1"/>
    <p:nvPr/>
  </p:nvSpPr>
  <p:spPr>
    <a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    <a:noFill/>
  </p:spPr>
  <p:txBody>
    <a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="{anchor}"/>
    <a:lstStyle/>
    {paragraphs_xml}
  </p:txBody>
</p:sp>"#
    )
}

fn build_para(text: &str, align: &str, sz: u32, bold: bool, color: &str, shadow: bool, spc_after: u32) -> String {
    let b_attr = if bold { " b=\"1\"" } else { "" };
    let effect_xml = if shadow {
        r#"<a:effectLst><a:outerShdw blurRad="63500" dist="25400" dir="5400000" algn="tl"><a:srgbClr val="000000"><a:alpha val="75000"/></a:srgbClr></a:outerShdw></a:effectLst>"#
    } else {
        ""
    };
    let spc_xml = if spc_after > 0 {
        format!(r#"<a:spcAft><a:spcPts val="{spc_after}"/></a:spcAft>"#)
    } else {
        String::new()
    };
    format!(
        r#"<a:p><a:pPr algn="{align}"><a:lnSpc><a:spcPct val="130000"/></a:lnSpc>{spc_xml}</a:pPr><a:r><a:rPr lang="zh-CN" sz="{sz}"{b_attr} dirty="0"><a:solidFill><a:srgbClr val="{color}"/></a:solidFill>{effect_xml}<a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>{}</a:t></a:r></a:p>"#,
        xml_esc(text)
    )
}

fn render_slide_xml(slide: &PptxSlideInput, th: &ThemeSpec) -> String {
    let mut shapes = String::new();
    let shadow = th.is_chroma || th.bg != "F6F2E9";

    match slide.kind.as_str() {
        "cover" => {
            let title = if slide.title.trim().is_empty() {
                "敬拜赞美"
            } else {
                slide.title.trim()
            };
            let title_sz = if title.chars().count() > 14 { 4400 } else { 5400 };
            let mut paras = build_para(title, "ctr", title_sz, true, th.accent, shadow, 1600);
            if !slide.subtitle.trim().is_empty() {
                paras.push_str(&build_para(
                    slide.subtitle.trim(),
                    "ctr",
                    2400,
                    false,
                    th.muted,
                    shadow,
                    0,
                ));
            }
            if th.is_chroma {
                shapes.push_str(&build_text_shape(
                    2,
                    "CoverText",
                    609_600,
                    4_450_000,
                    SLIDE_W - 1_219_200,
                    2_100_000,
                    "b",
                    &paras,
                ));
            } else {
                shapes.push_str(&build_text_shape(
                    2,
                    "CoverText",
                    762_000,
                    1_524_000,
                    SLIDE_W - 1_524_000,
                    3_810_000,
                    "ctr",
                    &paras,
                ));
            }
        }
        "scripture" => {
            let ref_text = slide.title.trim();
            if !ref_text.is_empty() {
                let p_ref = build_para(ref_text, "l", 2600, true, th.accent, shadow, 0);
                shapes.push_str(&build_text_shape(
                    2,
                    "ScriptureRef",
                    762_000,
                    457_200,
                    SLIDE_W - 1_524_000,
                    762_000,
                    "t",
                    &p_ref,
                ));
            }
            let sz = calc_lyric_font_sz(&slide.lines, th.is_chroma).min(3800);
            let mut paras = String::new();
            for line in &slide.lines {
                paras.push_str(&build_para(line, "l", sz, true, th.fg, shadow, 800));
            }
            if paras.is_empty() {
                paras.push_str(&build_para(" ", "l", sz, false, th.fg, false, 0));
            }
            shapes.push_str(&build_text_shape(
                3,
                "ScriptureBody",
                762_000,
                1_371_600,
                SLIDE_W - 1_524_000,
                4_724_400,
                "ctr",
                &paras,
            ));
        }
        _ => {
            // lyric
            let sz = calc_lyric_font_sz(&slide.lines, th.is_chroma);
            let mut paras = String::new();
            for line in &slide.lines {
                paras.push_str(&build_para(line, "ctr", sz, true, th.fg, shadow, 600));
            }
            if paras.is_empty() {
                paras.push_str(&build_para(" ", "ctr", sz, false, th.fg, false, 0));
            }
            if th.is_chroma {
                shapes.push_str(&build_text_shape(
                    2,
                    "LyricBody",
                    457_200,
                    4_450_000,
                    SLIDE_W - 914_400,
                    2_100_000,
                    "b",
                    &paras,
                ));
            } else {
                shapes.push_str(&build_text_shape(
                    2,
                    "LyricBody",
                    609_600,
                    762_000,
                    SLIDE_W - 1_219_200,
                    5_181_600,
                    "ctr",
                    &paras,
                ));
                if !slide.footer.trim().is_empty() {
                    let p_foot = build_para(slide.footer.trim(), "r", 1500, false, th.muted, false, 0);
                    shapes.push_str(&build_text_shape(
                        3,
                        "LyricFooter",
                        609_600,
                        6_150_000,
                        SLIDE_W - 1_219_200,
                        457_200,
                        "b",
                        &p_foot,
                    ));
                }
            }
        }
    }

    format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg>
      <p:bgPr>
        <a:solidFill><a:srgbClr val="{bg}"/></a:solidFill>
        <a:effectLst/>
      </p:bgPr>
    </p:bg>
    <p:spTree>
      <p:nvGrpSpPr>
        <p:cNvPr id="1" name=""/>
        <p:cNvGrpSpPr/>
        <p:nvPr/>
      </p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm>
      </p:grpSpPr>
      {shapes}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>"#,
        bg = th.bg,
    )
}

pub fn write_pptx_file(path: &Path, slides: &[PptxSlideInput], theme_name: &str) -> Result<(), String> {
    if slides.is_empty() {
        return Err("没有可生成的幻灯片内容".into());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let th = resolve_theme(theme_name);
    let file = std::fs::File::create(path).map_err(|e| format!("创建 PPTX 失败: {e}"))?;
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let mut write_entry = |name: &str, body: &str| -> Result<(), String> {
        zip.start_file(name, opts)
            .map_err(|e| format!("写入 {name} 失败: {e}"))?;
        zip.write_all(body.as_bytes())
            .map_err(|e| format!("写入 {name} 失败: {e}"))
    };

    // 1. [Content_Types].xml
    let mut slide_overrides = String::new();
    for i in 1..=slides.len() {
        slide_overrides.push_str(&format!(
            r#"  <Override PartName="/ppt/slides/slide{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>"#
        ));
        slide_overrides.push('\n');
    }
    let content_types = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
{slide_overrides}</Types>"#
    );
    write_entry("[Content_Types].xml", &content_types)?;

    // 2. _rels/.rels
    write_entry(
        "_rels/.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#,
    )?;

    // 3. ppt/presentation.xml & ppt/_rels/presentation.xml.rels
    let mut sld_id_list = String::new();
    let mut pres_rels = String::from(
        r#"  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>"#,
    );
    pres_rels.push('\n');
    for i in 1..=slides.len() {
        let rid = i + 1;
        let sld_id = 255 + i;
        sld_id_list.push_str(&format!(
            r#"    <p:sldId id="{sld_id}" r:id="rId{rid}"/>"#
        ));
        sld_id_list.push('\n');
        pres_rels.push_str(&format!(
            r#"  <Relationship Id="rId{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{i}.xml"/>"#
        ));
        pres_rels.push('\n');
    }
    let presentation_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst>
    <p:sldMasterId id="2147483648" r:id="rId1"/>
  </p:sldMasterIdLst>
  <p:sldIdLst>
{sld_id_list}  </p:sldIdLst>
  <p:sldSz cx="{SLIDE_W}" cy="{SLIDE_H}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>"#
    );
    write_entry("ppt/presentation.xml", &presentation_xml)?;
    write_entry(
        "ppt/_rels/presentation.xml.rels",
        &format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
{pres_rels}</Relationships>"#
        ),
    )?;

    // 4. slideMaster1, slideLayout1, theme1
    write_entry(
        "ppt/slideMasters/slideMaster1.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>"#,
    )?;
    write_entry(
        "ppt/slideMasters/_rels/slideMaster1.xml.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>"#,
    )?;
    write_entry(
        "ppt/slideLayouts/slideLayout1.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>"#,
    )?;
    write_entry(
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>"#,
    )?;
    write_entry(
        "ppt/theme/theme1.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="StagePlayer">
  <a:themeElements>
    <a:clrScheme name="StagePlayer">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1B1B1F"/></a:dk2>
      <a:lt2><a:srgbClr val="F2F2F6"/></a:lt2>
      <a:accent1><a:srgbClr val="E8C56A"/></a:accent1>
      <a:accent2><a:srgbClr val="3A6FE8"/></a:accent2>
      <a:accent3><a:srgbClr val="3DD55F"/></a:accent3>
      <a:accent4><a:srgbClr val="D1B4E2"/></a:accent4>
      <a:accent5><a:srgbClr val="92BEF0"/></a:accent5>
      <a:accent6><a:srgbClr val="9FD1B2"/></a:accent6>
      <a:hlink><a:srgbClr val="5C98E8"/></a:hlink>
      <a:folHlink><a:srgbClr val="92BEF0"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="StagePlayer">
      <a:majorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="StagePlayer">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>"#,
    )?;

    // 5. slides
    let slide_rel = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>"#;

    for (idx, s) in slides.iter().enumerate() {
        let i = idx + 1;
        let xml = render_slide_xml(s, &th);
        write_entry(&format!("ppt/slides/slide{i}.xml"), &xml)?;
        write_entry(&format!("ppt/slides/_rels/slide{i}.xml.rels"), slide_rel)?;
    }

    zip.finish().map_err(|e| format!("封装 PPTX 失败: {e}"))?;
    Ok(())
}

/// 导出为指定路径的 .pptx（需经保存对话框授权）
#[tauri::command]
pub async fn export_lyrics_pptx(
    approved: State<'_, ApprovedSavePaths>,
    path: String,
    slides: Vec<PptxSlideInput>,
    theme: Option<String>,
) -> Result<String, String> {
    approved.check(&path)?;
    let theme_name = theme.unwrap_or_else(|| "dark".into());
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        write_pptx_file(&p, &slides, &theme_name)?;
        Ok(p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 一键生成 .pptx 到应用数据目录 generated-ppt/，返回绝对路径供「文稿」模块直接载入播放
#[tauri::command]
pub async fn generate_lyrics_pptx_local(
    app: tauri::AppHandle,
    file_name: String,
    slides: Vec<PptxSlideInput>,
    theme: Option<String>,
) -> Result<String, String> {
    let theme_name = theme.unwrap_or_else(|| "dark".into());
    tauri::async_runtime::spawn_blocking(move || {
        let root = if let Some(d) = crate::store::portable_dir() {
            d
        } else {
            app.path().app_data_dir().map_err(|e| e.to_string())?
        };
        let dir = root.join("generated-ppt");
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {e}"))?;
        let safe: String = file_name
            .trim()
            .chars()
            .map(|c| {
                if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .take(80)
            .collect();
        let base = if safe.is_empty() {
            "敬拜诗歌".to_string()
        } else {
            safe
        };
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dest = dir.join(format!("{base}_{ts}.pptx"));
        write_pptx_file(&dest, &slides, &theme_name)?;
        Ok(dest.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}
