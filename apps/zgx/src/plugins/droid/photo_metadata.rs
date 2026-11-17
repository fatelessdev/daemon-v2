//! Removing photo data from an image before it joins a shared folder, as the
//! Factory desktop app does (`e8r`, R:197627; `NRr`, `$Rr`, `GRr`, `ZRr`). What
//! draws the picture stays, along with its orientation (rewritten as the only
//! EXIF tag); location, camera details, comments and the like go. An image
//! these can't walk returns `None`, and isn't added (`metadata-not-removed`).
//! Carried with its tests from the frozen GPUI app's
//! `crates/ui/src/harness/photo_metadata.rs` (B16a); shared_upload.rs calls it.
#![allow(dead_code)]

/// `e8r`: the bytes to upload for `content_type`.
pub fn without_metadata(bytes: &[u8], content_type: &str) -> Option<Vec<u8>> {
    match content_type {
        "image/jpeg" => jpeg(bytes),
        "image/png" => png(bytes),
        "image/webp" => webp(bytes),
        "image/gif" => gif(bytes),
        _ => Some(bytes.to_vec()),
    }
}

/// `Hit`: the kept ranges and inserted bytes, in order.
struct Kept<'a> {
    source: &'a [u8],
    out: Vec<u8>,
}

impl<'a> Kept<'a> {
    fn new(source: &'a [u8]) -> Self {
        Self { source, out: Vec::with_capacity(source.len()) }
    }

    fn keep(&mut self, start: usize, end: usize) {
        self.out.extend_from_slice(&self.source[start..end]);
    }

    fn insert(&mut self, bytes: &[u8]) {
        self.out.extend_from_slice(bytes);
    }
}

fn starts(bytes: &[u8], prefix: &[u8], at: usize) -> bool {
    bytes.get(at..at + prefix.len()) == Some(prefix)
}

fn be16(bytes: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?) as usize)
}

fn be32(bytes: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?) as usize)
}

fn le32(bytes: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?) as usize)
}

const EXIF_HEADER: &[u8] = b"Exif\0\0";
/// `Yji`: the TIFF tag for orientation; `Jji`: its SHORT type.
const ORIENTATION_TAG: u16 = 274;
const SHORT: u16 = 3;

/// `Zji`: the orientation a TIFF block records, 0 when it records none.
fn tiff_orientation(tiff: &[u8]) -> u16 {
    fn read(tiff: &[u8]) -> Option<u16> {
        if tiff.len() < 8 {
            return None;
        }
        let little = match &tiff[..2] {
            b"II" => true,
            b"MM" => false,
            _ => return None,
        };
        let u16_at = |at: usize| -> Option<u16> {
            let raw: [u8; 2] = tiff.get(at..at + 2)?.try_into().ok()?;
            Some(if little { u16::from_le_bytes(raw) } else { u16::from_be_bytes(raw) })
        };
        let u32_at = |at: usize| -> Option<usize> {
            let raw: [u8; 4] = tiff.get(at..at + 4)?.try_into().ok()?;
            Some(if little { u32::from_le_bytes(raw) } else { u32::from_be_bytes(raw) } as usize)
        };
        if u16_at(2)? != 42 {
            return None;
        }
        let directory = u32_at(4)?;
        for entry in 0..u16_at(directory)? as usize {
            let at = directory + 2 + entry * 12;
            if at + 12 > tiff.len() {
                return None;
            }
            if u16_at(at)? != ORIENTATION_TAG {
                continue;
            }
            if u16_at(at + 2)? != SHORT {
                return None;
            }
            let orientation = u16_at(at + 8)?;
            return (1..=8).contains(&orientation).then_some(orientation);
        }
        None
    }
    read(tiff).unwrap_or(0)
}

/// `eFi`: the same, for a block that may start with the EXIF header.
fn exif_orientation(block: &[u8]) -> u16 {
    tiff_orientation(block.strip_prefix(EXIF_HEADER).unwrap_or(block))
}

/// `YKt`: a TIFF block holding only the orientation.
fn orientation_tiff(orientation: u16) -> [u8; 26] {
    let mut tiff = [0u8; 26];
    tiff[..2].copy_from_slice(b"MM");
    tiff[2..4].copy_from_slice(&42u16.to_be_bytes());
    tiff[4..8].copy_from_slice(&8u32.to_be_bytes());
    tiff[8..10].copy_from_slice(&1u16.to_be_bytes());
    tiff[10..12].copy_from_slice(&ORIENTATION_TAG.to_be_bytes());
    tiff[12..14].copy_from_slice(&SHORT.to_be_bytes());
    tiff[14..18].copy_from_slice(&1u32.to_be_bytes());
    tiff[18..20].copy_from_slice(&orientation.to_be_bytes());
    tiff
}

// JPEG markers (`wRr`, `_Rr`, `Mwn`, `Kji`, `TRr`, `kRr`, `RRr`, `BRr`).
const SOS: u8 = 218;
const EOI: u8 = 217;
const APP0: u8 = 224;
const APP1: u8 = 225;
const APP2: u8 = 226;
const APP14: u8 = 238;
const APP15: u8 = 239;
const COM: u8 = 254;

/// `Xji`: a marker with no length.
fn standalone(marker: u8) -> bool {
    marker == 1 || (208..=215).contains(&marker)
}

/// `LRr`: a segment that draws the picture: everything but comments and
/// application data, save a plain JFIF header, a colour profile and Adobe's.
fn keeps_segment(segment: &[u8], marker: u8) -> bool {
    if marker == COM {
        return false;
    }
    if !(APP0..=APP15).contains(&marker) {
        return true;
    }
    match marker {
        APP0 => starts(segment, b"JFIF\0", 4) && segment.get(16) == Some(&0) && segment.get(17) == Some(&0),
        APP2 => starts(segment, b"ICC_PROFILE\0", 4),
        APP14 => true,
        _ => false,
    }
}

/// `ORr`: past a scan's entropy-coded data.
fn scan_end(bytes: &[u8], from: usize) -> usize {
    let mut at = from;
    while at < bytes.len() {
        if bytes[at] != 255 {
            at += 1;
            continue;
        }
        let next = bytes.get(at + 1).copied().unwrap_or(0);
        if next == 255 {
            at += 1;
        } else if next < 192 || standalone(next) {
            at += 2;
        } else {
            return at;
        }
    }
    bytes.len()
}

/// `NRr`.
fn jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    if !starts(bytes, &[255, 216], 0) {
        return None;
    }
    let mut kept = Kept::new(bytes);
    kept.keep(0, 2);
    let mut oriented = false;
    let mut at = 2;
    while at < bytes.len() {
        if bytes[at] != 255 {
            at += 1;
            continue;
        }
        while bytes.get(at + 1) == Some(&255) {
            at += 1;
        }
        if at + 2 > bytes.len() {
            return None;
        }
        let marker = bytes[at + 1];
        if marker == EOI {
            kept.keep(at, at + 2);
            return Some(kept.out);
        }
        if standalone(marker) {
            kept.keep(at, at + 2);
            at += 2;
            continue;
        }
        let end = at + 2 + be16(bytes, at + 2)?;
        if end < at + 4 || end > bytes.len() {
            return None;
        }
        if marker == APP1 {
            let block = &bytes[at + 4..end];
            if !oriented && block.starts_with(EXIF_HEADER) {
                oriented = true;
                let orientation = tiff_orientation(&block[EXIF_HEADER.len()..]);
                if orientation > 1 {
                    let tiff = orientation_tiff(orientation);
                    kept.insert(&[255, APP1]);
                    kept.insert(&((2 + EXIF_HEADER.len() + tiff.len()) as u16).to_be_bytes());
                    kept.insert(EXIF_HEADER);
                    kept.insert(&tiff);
                }
            }
        } else if keeps_segment(&bytes[at..end], marker) {
            kept.keep(at, end);
        }
        at = end;
        if marker == SOS {
            at = scan_end(bytes, at);
            kept.keep(end, at);
        }
    }
    Some(kept.out)
}

/// `jRr`: the ancillary PNG chunks that change how it draws.
const PNG_KEPT: [&[u8; 4]; 15] = [
    b"tRNS", b"gAMA", b"cHRM", b"sRGB", b"iCCP", b"cICP", b"mDCV", b"cLLI", b"sBIT", b"bKGD", b"hIST", b"pHYs", b"sPLT",
    b"acTL", b"fcTL",
];
/// `URr`: each orientation block's CRC, from 2 up.
const PNG_ORIENTATION_CRC: [u32; 7] =
    [573075322, 2220844238, 1106795072, 3884929524, 3597093737, 1880113373, 2253926452];

/// `$Rr`.
fn png(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 8 {
        return None;
    }
    let mut kept = Kept::new(bytes);
    kept.keep(0, 8);
    let mut oriented = false;
    let mut at = 8;
    while at + 12 <= bytes.len() {
        let end = at + 12 + be32(bytes, at)?;
        if end > bytes.len() {
            return None;
        }
        let kind = &bytes[at + 4..at + 8];
        if kind == b"eXIf" && !oriented {
            oriented = true;
            let orientation = exif_orientation(&bytes[at + 8..end - 4]);
            if orientation > 1 {
                let tiff = orientation_tiff(orientation);
                kept.insert(&(tiff.len() as u32).to_be_bytes());
                kept.insert(b"eXIf");
                kept.insert(&tiff);
                kept.insert(&PNG_ORIENTATION_CRC[orientation as usize - 2].to_be_bytes());
            }
        }
        // `FRr`: an uppercase first letter is a critical chunk.
        if kind[0].is_ascii_uppercase() || kind == b"fdAT" || PNG_KEPT.iter().any(|k| k.as_slice() == kind) {
            kept.keep(at, end);
        }
        if kind == b"IEND" {
            return Some(kept.out);
        }
        at = end;
    }
    None
}

/// `HRr`: the WebP chunks that draw the picture.
const WEBP_KEPT: [&[u8; 4]; 6] = [b"VP8 ", b"VP8L", b"ALPH", b"ANIM", b"ANMF", b"ICCP"];
/// VP8X's flags: EXIF (`tFi`) and XMP.
const WEBP_EXIF_FLAG: u8 = 8;
const WEBP_XMP_FLAG: u8 = 4;

/// `GRr`.
fn webp(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 12 {
        return None;
    }
    let total = 8 + le32(bytes, 4)?;
    if total > bytes.len() {
        return None;
    }
    let mut kept = Kept::new(bytes);
    kept.keep(0, 12);
    let mut flags_at = None;
    let mut orientation = 0;
    let mut at = 12;
    while at + 8 <= total {
        let size = le32(bytes, at + 4)?;
        if at + 8 + size > total {
            return None;
        }
        let end = (at + 8 + size + size % 2).min(total);
        let kind = &bytes[at..at + 4];
        if kind == b"VP8X" && size >= 1 {
            flags_at = Some(kept.out.len() + 8);
            kept.keep(at, end);
            let flags = flags_at.expect("set above");
            kept.out[flags] &= !(WEBP_EXIF_FLAG | WEBP_XMP_FLAG);
        } else if kind == b"EXIF" && orientation == 0 {
            orientation = exif_orientation(&bytes[at + 8..at + 8 + size]);
            if orientation > 1 {
                let tiff = orientation_tiff(orientation);
                kept.insert(b"EXIF");
                kept.insert(&(tiff.len() as u32).to_le_bytes());
                kept.insert(&tiff);
            }
        } else if WEBP_KEPT.iter().any(|k| k.as_slice() == kind) {
            kept.keep(at, end);
        }
        at = end;
    }
    if let Some(flags) = flags_at
        && orientation > 1
    {
        kept.out[flags] += WEBP_EXIF_FLAG;
    }
    let size = (kept.out.len() - 8) as u32;
    kept.out[4..8].copy_from_slice(&size.to_le_bytes());
    Some(kept.out)
}

// GIF blocks (`VRr`, `qRr`, `WRr`, `KRr`, `YRr`).
const GIF_EXTENSION: u8 = 33;
const GIF_IMAGE: u8 = 44;
const GIF_TRAILER: u8 = 59;
const GIF_COMMENT: u8 = 254;
const GIF_APPLICATION: u8 = 255;
/// `JRr`: the application blocks that change how it plays.
const GIF_KEPT: [&[u8]; 3] = [b"\x0bNETSCAPE2.0", b"\x0bANIMEXTS1.0", b"\x0bICCRGBG1012"];

/// `Own`: a colour table's size.
fn gif_table(flags: u8) -> usize {
    if flags & 128 != 0 { 3 << ((flags % 8) + 1) } else { 0 }
}

/// `Pwn`: past a run of sub-blocks.
fn gif_blocks_end(bytes: &[u8], from: usize) -> Option<usize> {
    let mut at = from;
    while at < bytes.len() {
        let size = bytes[at] as usize;
        at += 1 + size;
        if size == 0 {
            return Some(at);
        }
    }
    None
}

/// `ZRr`.
fn gif(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 13 {
        return None;
    }
    let mut at = 13 + gif_table(bytes[10]);
    if at > bytes.len() {
        return None;
    }
    let mut kept = Kept::new(bytes);
    kept.keep(0, at);
    while at < bytes.len() {
        let block = bytes[at];
        if block == GIF_TRAILER {
            kept.keep(at, at + 1);
            return Some(kept.out);
        }
        let (end, dropped) = if block == GIF_EXTENSION && at + 2 <= bytes.len() {
            let label = bytes[at + 1];
            let application = GIF_KEPT.iter().any(|kept| starts(bytes, kept, at + 2));
            (gif_blocks_end(bytes, at + 2)?, label == GIF_COMMENT || (label == GIF_APPLICATION && !application))
        } else if block == GIF_IMAGE && at + 10 <= bytes.len() {
            let data = at + 10 + gif_table(bytes[at + 9]);
            (gif_blocks_end(bytes, data + 1)?, false)
        } else {
            return None;
        };
        if end > bytes.len() {
            return None;
        }
        if !dropped {
            kept.keep(at, end);
        }
        at = end;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment(marker: u8, data: &[u8]) -> Vec<u8> {
        let mut out = vec![255, marker];
        out.extend_from_slice(&((data.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(data);
        out
    }

    fn exif(orientation: u16) -> Vec<u8> {
        // A little-endian TIFF with the orientation and a location-like tag.
        let mut tiff = b"II".to_vec();
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&2u16.to_le_bytes());
        for (tag, value) in [(34853u16, 77u16), (ORIENTATION_TAG, orientation)] {
            tiff.extend_from_slice(&tag.to_le_bytes());
            tiff.extend_from_slice(&SHORT.to_le_bytes());
            tiff.extend_from_slice(&1u32.to_le_bytes());
            tiff.extend_from_slice(&value.to_le_bytes());
            tiff.extend_from_slice(&[0, 0]);
        }
        tiff.extend_from_slice(&[0; 4]);
        let mut block = EXIF_HEADER.to_vec();
        block.extend_from_slice(&tiff);
        block
    }

    #[test]
    fn jpeg_keeps_the_picture_and_its_orientation_only() {
        let mut image = vec![255, 216];
        image.extend(segment(APP1, &exif(6)));
        image.extend(segment(COM, b"taken at home"));
        image.extend(segment(APP0, b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0"));
        image.extend(segment(219, b"quant"));
        image.extend(segment(SOS, b"hdr"));
        image.extend_from_slice(&[1, 2, 255, 0, 3, 255, 208, 4]);
        image.extend_from_slice(&[255, EOI]);

        let clean = without_metadata(&image, "image/jpeg").expect("walks");
        assert!(!clean.windows(13).any(|w| w == b"taken at home"));
        assert!(clean.windows(5).any(|w| w == b"quant"));
        assert!(clean.windows(5).any(|w| w == b"JFIF\0"));
        assert!(clean.ends_with(&[1, 2, 255, 0, 3, 255, 208, 4, 255, EOI]));
        // The orientation survives, rewritten as the only tag.
        let at = clean.windows(6).position(|w| w == EXIF_HEADER).expect("orientation kept");
        assert_eq!(tiff_orientation(&clean[at + 6..]), 6);
        assert_eq!(&clean[at + 14..at + 16], &1u16.to_be_bytes());
    }

    #[test]
    fn jpeg_with_a_broken_segment_is_refused() {
        let mut image = vec![255, 216, 255, 219];
        image.extend_from_slice(&500u16.to_be_bytes());
        assert_eq!(without_metadata(&image, "image/jpeg"), None);
        assert_eq!(without_metadata(b"not a jpeg", "image/jpeg"), None);
    }

    fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = (data.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        out.extend_from_slice(&[0; 4]);
        out
    }

    #[test]
    fn png_drops_text_and_keeps_what_draws() {
        let mut image = b"\x89PNG\r\n\x1a\n".to_vec();
        image.extend(chunk(b"IHDR", b"head"));
        image.extend(chunk(b"tEXt", b"secret place"));
        image.extend(chunk(b"pHYs", b"dpi"));
        image.extend(chunk(b"eXIf", &exif(1)));
        image.extend(chunk(b"IDAT", b"pixels"));
        image.extend(chunk(b"IEND", b""));
        let clean = without_metadata(&image, "image/png").expect("walks");
        assert!(!clean.windows(12).any(|w| w == b"secret place"));
        assert!(!clean.windows(4).any(|w| w == b"eXIf"));
        for kept in [b"IHDR", b"pHYs", b"IDAT", b"IEND"] {
            assert!(clean.windows(4).any(|w| w == kept.as_slice()));
        }
        // Cut short, it never reaches IEND.
        assert_eq!(without_metadata(&image[..image.len() - 12], "image/png"), None);
    }

    #[test]
    fn webp_clears_the_flags_and_fixes_its_size() {
        fn riff(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            let mut out = kind.to_vec();
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(data);
            if data.len() % 2 == 1 {
                out.push(0);
            }
            out
        }
        let mut body = b"WEBP".to_vec();
        body.extend(riff(b"VP8X", &[WEBP_EXIF_FLAG | WEBP_XMP_FLAG | 16, 0, 0, 0, 1, 2, 3, 4, 5, 6]));
        body.extend(riff(b"VP8 ", b"pixels"));
        body.extend(riff(b"EXIF", &exif(3)));
        body.extend(riff(b"XMP ", b"where it was"));
        let mut image = b"RIFF".to_vec();
        image.extend_from_slice(&(body.len() as u32).to_le_bytes());
        image.extend(body);

        let clean = without_metadata(&image, "image/webp").expect("walks");
        assert!(!clean.windows(12).any(|w| w == b"where it was"));
        assert_eq!(le32(&clean, 4), Some(clean.len() - 8));
        // Alpha stays set; EXIF is back on for the rewritten orientation; XMP is off.
        assert_eq!(clean[20], 16 | WEBP_EXIF_FLAG);
        let at = clean.windows(4).position(|w| w == b"EXIF").expect("orientation kept");
        assert_eq!(tiff_orientation(&clean[at + 8..]), 3);
    }

    #[test]
    fn gif_drops_comments_and_unknown_applications() {
        let mut image = b"GIF89a".to_vec();
        image.extend_from_slice(&[1, 0, 1, 0, 0, 0, 0]);
        image.extend_from_slice(&[GIF_EXTENSION, GIF_APPLICATION]);
        image.extend_from_slice(b"\x0bNETSCAPE2.0\x03\x01\0\0\0");
        image.extend_from_slice(&[GIF_EXTENSION, GIF_COMMENT, 5]);
        image.extend_from_slice(b"hello\0");
        image.extend_from_slice(&[GIF_EXTENSION, GIF_APPLICATION]);
        image.extend_from_slice(b"\x0bXMP DataXMP\x02hi\0");
        image.extend_from_slice(&[GIF_IMAGE, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 9, 0]);
        image.push(GIF_TRAILER);
        let clean = without_metadata(&image, "image/gif").expect("walks");
        assert!(clean.windows(8).any(|w| w == b"NETSCAPE"));
        assert!(!clean.windows(5).any(|w| w == b"hello"));
        assert!(!clean.windows(3).any(|w| w == b"XMP"));
        assert_eq!(clean.last(), Some(&GIF_TRAILER));
    }

    #[test]
    fn a_pdf_is_left_alone() {
        assert_eq!(without_metadata(b"%PDF-1.7", "application/pdf"), Some(b"%PDF-1.7".to_vec()));
    }
}
