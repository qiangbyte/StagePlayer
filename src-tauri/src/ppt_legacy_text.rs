//! Read embedded Unicode text from a single-save PowerPoint binary.
//! Unsupported layouts or incremental revisions fall back to Office conversion.
use super::{PptxDoc, Slide, TextBox, TextLine};
use std::{collections::HashMap, io::Read, path::Path};

fn word(data: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?) as usize)
}

fn record<'a>(input: &mut &'a [u8]) -> Option<(usize, usize, &'a [u8])> {
    let header = word(input, 0)?;
    let len = word(input, 4)?;
    let body = input.get(8..8 + len)?;
    *input = input.get(8 + len..)?;
    Some((header >> 16, header & 65535, body))
}

fn body_at(data: &[u8], offset: usize, expected: usize) -> Option<&[u8]> {
    let (kind, _, body) = record(&mut data.get(offset..)?)?;
    (kind == expected).then_some(body)
}

fn text_in(mut data: &[u8], depth: usize, lines: &mut Vec<TextLine>) -> Option<()> {
    if depth > 32 {
        return None;
    }
    while !data.is_empty() {
        let (kind, flags, body) = record(&mut data)?;
        match kind {
            4000 => {
                // TextCharsAtom
                if body.len() % 2 != 0 {
                    return None;
                }
                let units: Vec<_> = body
                    .chunks_exact(2)
                    .map(|b| u16::from_le_bytes([b[0], b[1]]))
                    .collect();
                let text = String::from_utf16(&units).ok()?;
                for line in text
                    .split(['\r', '\n', '\u{b}'])
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                {
                    if lines.len() >= 4096 {
                        return None;
                    }
                    lines.push(TextLine {
                        text: line.into(),
                        size: None,
                        color: None,
                        bold: false,
                        align: "l".into(),
                    });
                }
            }
            4008 | 3998 => return None, // TextBytesAtom or outline reference
            _ if flags & 15 == 15 || kind == 0xf00d => text_in(body, depth + 1, lines)?,
            _ => {}
        }
    }
    Some(())
}

pub(super) fn read(path: &Path) -> Option<PptxDoc> {
    let mut file = cfb::open(path).ok()?;
    let mut user = [0u8; 20];
    file.open_stream("Current User")
        .ok()?
        .read_exact(&mut user)
        .ok()?;
    let mut stream = file.open_stream("PowerPoint Document").ok()?;
    if stream.len() > 64 * 1024 * 1024 {
        return None;
    }
    let mut data = Vec::new();
    stream.read_to_end(&mut data).ok()?;
    let edit = body_at(&data, word(&user, 16)?, 4085)?;
    if word(edit, 8)? != 0 {
        return None;
    }
    let mut directory = body_at(&data, word(edit, 12)?, 6002)?;
    let mut offsets = HashMap::new();
    while !directory.is_empty() {
        let header = word(directory, 0)?;
        directory = &directory[4..];
        for i in 0..header >> 20 {
            if offsets.len() >= 100000 {
                return None;
            }
            offsets.insert((header & 0xfffff) + i, word(directory, 0)?);
            directory = &directory[4..];
        }
    }
    let mut doc = body_at(&data, *offsets.get(&word(edit, 16)?)?, 1000)?;
    let mut slides = Vec::new();
    let mut seen = std::collections::HashSet::new();
    while !doc.is_empty() {
        let (kind, flags, mut list) = record(&mut doc)?;
        if kind != 4080 || flags >> 4 != 0 {
            continue;
        }
        // SlideListWithText references determine presentation order, not file offsets.
        while !list.is_empty() {
            let (kind, _, persist) = record(&mut list)?;
            if kind != 1011 || slides.len() >= 4096 {
                return None;
            }
            let offset = *offsets.get(&word(persist, 0)?)?;
            if !seen.insert(offset) {
                return None;
            }
            let mut lines = Vec::new();
            text_in(body_at(&data, offset, 1006)?, 0, &mut lines)?;
            let mut slide = Slide {
                index: slides.len(),
                ..Default::default()
            };
            if !lines.is_empty() {
                slide.text_boxes.push(TextBox {
                    x: 0.,
                    y: 0.,
                    w: 100.,
                    h: 100.,
                    lines,
                });
            }
            slides.push(slide);
        }
    }
    if slides.iter().all(|s| s.text_boxes.is_empty()) {
        return None;
    }
    Some(PptxDoc {
        name: path.file_stem()?.to_string_lossy().into_owned(),
        slide_width: 0.,
        slide_height: 0.,
        slides,
    })
}
