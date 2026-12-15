use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

// 头尾指纹仅作初筛。剪辑前后时长、片头、片尾都相同的文件，中间仍可能不同。
pub(super) fn same_content(a: &Path, b: &Path) -> io::Result<bool> {
    let mut left = File::open(a)?;
    let mut right = File::open(b)?;
    let len = left.metadata()?.len();
    if len != right.metadata()?.len() {
        return Ok(false);
    }
    compare_bytes(&mut left, &mut right, len)
}

fn compare_bytes(mut a: impl Read, mut b: impl Read, mut remaining: u64) -> io::Result<bool> {
    let mut left = vec![0u8; 256 * 1024];
    let mut right = vec![0u8; left.len()];
    while remaining > 0 {
        let n = remaining.min(left.len() as u64) as usize;
        a.read_exact(&mut left[..n])?;
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
        remaining -= n as u64;
    }
    Ok(true)
}

#[test]
fn middle_edit_is_not_a_duplicate() {
    let original = vec![0u8; 700_001];
    let mut edited = original.clone();
    let len = original.len() as u64;
    assert!(compare_bytes(&original[..], &edited[..], len).unwrap());
    edited[300_000] = 1;
    assert!(!compare_bytes(&original[..], &edited[..], len).unwrap());
    assert!(compare_bytes(&original[..], &original[..400_000], len).is_err());
}
