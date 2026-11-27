// Type0 font embedding with Identity-H encoding, as a subset of each face.
//
// **Only the glyphs the cards print are embedded.** A whole Montserrat is 336 KB;
// a code sheet draws a few dozen distinct glyphs. Ported from bizcard's
// src/fonts.rs, adapted to how this crate builds its output: thousands of card
// Form XObjects are written *before* anyone knows which glyphs the last row will
// need, so the content streams are written with the font's original glyph IDs
// while every `encode_text_gids_for` call records what it was asked for, and
// `finalize_font_subsets` then subsets, writes the font objects and rewrites the
// `Tj` strings of the cards into the subset's numbering. No second layout pass.

use lopdf::content::Content;
use lopdf::{Document, Object, ObjectId, Stream, Dictionary, StringFormat};
use subsetter::GlyphRemapper;
use ttf_parser::{Face, GlyphId};
use std::cell::RefCell;
use std::collections::BTreeMap;

pub(crate) static MONTSERRAT_BOLD_TTF: &[u8] = include_bytes!("assets/fonts/Montserrat-Bold.ttf");

// A font prepared for the PDF, plus the parsed face used to measure glyph
// metrics when laying out text. Its `font_id` is reserved at once, so card
// resource dictionaries can name it, and filled in by `finalize_font_subsets`.
pub(crate) struct EmbeddedFont<'a> {
    pub face: Face<'a>,
    pub units_per_em: i32,
    pub font_id: lopdf::ObjectId,
    pub resource_name: Vec<u8>,
    // The original bytes, kept for the subsetter — `Face` does not hand them back.
    pub bytes: &'a [u8],
    // Every glyph a card has asked this face to draw, against a character that
    // selected it (for the ToUnicode map). Interior mutability because drawing
    // borrows the font immutably.
    pub used: RefCell<BTreeMap<u16, char>>,
}

impl<'a> EmbeddedFont<'a> {
    // For tests that build a font without a document.
    #[cfg(test)]
    pub(crate) fn detached(bytes: &'a [u8], font_id: lopdf::ObjectId, resource_name: &[u8]) -> Self {
        let face = Face::parse(bytes, 0).unwrap();
        EmbeddedFont {
            units_per_em: face.units_per_em() as i32,
            face,
            font_id,
            resource_name: resource_name.to_vec(),
            bytes,
            used: RefCell::new(BTreeMap::new()),
        }
    }
}

// Whether the face's outlines are PostScript (CFF), as in an `.otf` from a foundry,
// rather than TrueType `glyf`. The two embed differently: see `finalize_font_subsets`.
fn has_cff_outlines(face: &Face) -> bool {
    let raw = face.raw_face();
    raw.table(ttf_parser::Tag::from_bytes(b"CFF ")).is_some()
        && raw.table(ttf_parser::Tag::from_bytes(b"glyf")).is_none()
}

// Derive a PDF BaseFont name from the font's PostScript name, falling back
// to a generic "CustomFontN" name (1-based) if it has none.
fn font_base_name(face: &Face, index: usize) -> String {
    face.names()
        .into_iter()
        .find(|n| n.name_id == ttf_parser::name_id::POST_SCRIPT_NAME && n.is_unicode())
        .and_then(|n| n.to_string())
        .map(|s| s.replace(' ', ""))
        .unwrap_or_else(|| format!("CustomFont{}", index + 1))
}

// Parse each font in `font_bytes_list` and reserve its PDF object, returning the
// handles needed to lay out and reference the fonts in card content streams.
// Nothing is embedded yet: call `finalize_font_subsets` once the cards are built.
// Identity-H means card text is written as 2-byte glyph IDs (see
// `encode_text_gids_for`), so any Unicode character the font contains — including
// Romanian diacritics ș/ț/ă — renders correctly, unlike a simple WinAnsi font
// which can only address a single-byte Latin-1 subset.
pub(crate) fn embed_fonts<'a>(doc: &mut Document, font_bytes_list: &[&'a [u8]]) -> Result<Vec<EmbeddedFont<'a>>, Box<dyn std::error::Error>> {
    let mut embedded_fonts = Vec::new();
    for (i, font_bytes) in font_bytes_list.iter().enumerate() {
        let face = Face::parse(font_bytes, 0)?;
        let units_per_em = face.units_per_em() as i32;
        let font_id = doc.add_object(Object::Dictionary(Dictionary::new()));
        embedded_fonts.push(EmbeddedFont {
            face,
            units_per_em,
            font_id,
            resource_name: format!("F{}", i + 1).into_bytes(),
            bytes: font_bytes,
            used: RefCell::new(BTreeMap::new()),
        });
    }
    Ok(embedded_fonts)
}

// Subset every font to the glyphs the cards drew, write the font objects, and
// rewrite the cards' text into the subset's numbering. Call after the card
// XObjects (`card_ids`) are built and before the document is saved.
pub(crate) fn finalize_font_subsets(
    doc: &mut Document,
    fonts: &[EmbeddedFont<'_>],
    card_ids: &[ObjectId],
) -> Result<(), Box<dyn std::error::Error>> {
    let mut remappers = Vec::with_capacity(fonts.len());
    for (i, ef) in fonts.iter().enumerate() {
        remappers.push(write_subset_font(doc, ef, i)?);
    }
    remap_card_text(doc, fonts, &remappers, card_ids)
}

fn write_subset_font(doc: &mut Document, ef: &EmbeddedFont<'_>, index: usize) -> Result<GlyphRemapper, Box<dyn std::error::Error>> {
    let face = &ef.face;
    let base_name = font_base_name(face, index);
    let units_per_em_f = ef.units_per_em as f32;
    let used = ef.used.borrow();

    // `GlyphRemapper::new` seeds .notdef at 0 and assigns the rest consecutively in
    // the order offered, so the ids handed out here are exactly the ids
    // `remapped_gids` yields below. `subset` clones it before forming the glyph
    // closure, so components pulled in for composite glyphs (every accented
    // character) are appended after these ids and never shift them.
    let mut remapper = GlyphRemapper::new();
    for &gid in used.keys() {
        remapper.remap(gid);
    }
    let subset = subsetter::subset(ef.bytes, 0, &remapper)?;

    // TrueType outlines go in as `FontFile2` under a `CIDFontType2`. A CFF font
    // (`OTTO`) cannot: a viewer would read its PostScript outlines as `glyf` and
    // draw nothing. It goes in as `FontFile3` /OpenType under a `CIDFontType0`,
    // which needs PDF 1.6.
    let cff = has_cff_outlines(face);
    let mut font_stream_dict = Dictionary::new();
    if cff {
        font_stream_dict.set("Subtype", Object::Name(b"OpenType".to_vec()));
        if doc.version.as_str() < "1.6" {
            doc.version = "1.6".to_string();
        }
    } else {
        font_stream_dict.set("Length1", Object::Integer(subset.len() as i64));
    }
    let mut font_stream = Stream::new(font_stream_dict, subset);
    let _ = font_stream.compress();
    let font_stream_id = doc.add_object(font_stream);

    let ascender = face.ascender();
    let descender = face.descender();
    let bbox = face.global_bounding_box();
    let mut fd_dict = Dictionary::new();
    fd_dict.set("Type", Object::Name(b"FontDescriptor".to_vec()));
    fd_dict.set("FontName", Object::Name(base_name.clone().into_bytes()));
    fd_dict.set(if cff { "FontFile3" } else { "FontFile2" }, Object::Reference(font_stream_id));
    fd_dict.set("Flags", Object::Integer(32));
    fd_dict.set("FontBBox", Object::Array(vec![
        Object::Integer(bbox.x_min as i64),
        Object::Integer(bbox.y_min as i64),
        Object::Integer(bbox.x_max as i64),
        Object::Integer(bbox.y_max as i64),
    ]));
    fd_dict.set("ItalicAngle", Object::Integer(0));
    fd_dict.set("Ascent", Object::Integer(ascender as i64));
    fd_dict.set("Descent", Object::Integer(descender as i64));
    fd_dict.set("CapHeight", Object::Integer((ascender * 7 / 10) as i64)); // Approximation
    fd_dict.set("StemV", Object::Integer(80));
    let fd_id = doc.add_object(Object::Dictionary(fd_dict));

    // Widths for the subset's own CIDs, measured off the *original* face at the
    // *original* glyph. `remapped_gids` yields old glyphs in new-id order from 0,
    // so the array is one contiguous run from CID 0. Components the closure added
    // sit beyond the end and fall back to `DW`; nothing addresses them directly.
    let glyph_widths: Vec<Object> = remapper
        .remapped_gids()
        .map(|old| {
            let advance = face.glyph_hor_advance(GlyphId(old)).unwrap_or(0);
            Object::Integer((advance as f32 / units_per_em_f * 1000.0).round() as i64)
        })
        .collect();
    let w_array = vec![Object::Integer(0), Object::Array(glyph_widths)];

    let mut cid_sysinfo = Dictionary::new();
    cid_sysinfo.set("Registry", Object::String(b"Adobe".to_vec(), StringFormat::Literal));
    cid_sysinfo.set("Ordering", Object::String(b"Identity".to_vec(), StringFormat::Literal));
    cid_sysinfo.set("Supplement", Object::Integer(0));
    let mut cid_dict = Dictionary::new();
    cid_dict.set("Type", Object::Name(b"Font".to_vec()));
    cid_dict.set(
        "Subtype",
        Object::Name(if cff { b"CIDFontType0".to_vec() } else { b"CIDFontType2".to_vec() }),
    );
    cid_dict.set("BaseFont", Object::Name(base_name.clone().into_bytes()));
    cid_dict.set("CIDSystemInfo", Object::Dictionary(cid_sysinfo));
    cid_dict.set("FontDescriptor", Object::Reference(fd_id));
    if !cff {
        cid_dict.set("CIDToGIDMap", Object::Name(b"Identity".to_vec()));
    }
    cid_dict.set("DW", Object::Integer(1000));
    cid_dict.set("W", Object::Array(w_array));
    let cid_id = doc.add_object(Object::Dictionary(cid_dict));

    // ToUnicode CMap so selecting/copying the rendered text yields the
    // original characters rather than raw glyph IDs.
    let mut tu_stream =
        Stream::new(Dictionary::new(), build_to_unicode_cmap(&remapper, &used).into_bytes());
    let _ = tu_stream.compress();
    let tu_id = doc.add_object(tu_stream);

    let mut type0 = Dictionary::new();
    type0.set("Type", Object::Name(b"Font".to_vec()));
    type0.set("Subtype", Object::Name(b"Type0".to_vec()));
    type0.set("BaseFont", Object::Name(base_name.into_bytes()));
    type0.set("Encoding", Object::Name(b"Identity-H".to_vec()));
    type0.set("DescendantFonts", Object::Array(vec![Object::Reference(cid_id)]));
    type0.set("ToUnicode", Object::Reference(tu_id));
    doc.objects.insert(ef.font_id, Object::Dictionary(type0));
    Ok(remapper)
}

// Translate the glyph IDs in the cards' `Tj` strings from the font's own numbering
// to the subset's. The font in force is tracked through `Tf`.
fn remap_card_text(
    doc: &mut Document,
    fonts: &[EmbeddedFont<'_>],
    remappers: &[GlyphRemapper],
    card_ids: &[ObjectId],
) -> Result<(), Box<dyn std::error::Error>> {
    for &id in card_ids {
        let Ok(Object::Stream(stream)) = doc.get_object_mut(id) else { continue };
        let data = if stream.dict.has(b"Filter") { stream.decompressed_content()? } else { stream.content.clone() };
        let mut content = Content::decode(&data)?;
        let mut current: Option<usize> = None;
        for op in &mut content.operations {
            match op.operator.as_str() {
                "Tf" => {
                    if let Some(Object::Name(name)) = op.operands.first() {
                        current = fonts.iter().position(|f| &f.resource_name == name);
                    }
                }
                "Tj" => {
                    if let (Some(i), Some(Object::String(bytes, _))) = (current, op.operands.first_mut()) {
                        for pair in bytes.chunks_exact_mut(2) {
                            let gid = (u16::from(pair[0]) << 8) | u16::from(pair[1]);
                            let code = remappers[i].get(gid).unwrap_or(0);
                            pair[0] = (code >> 8) as u8;
                            pair[1] = (code & 0xff) as u8;
                        }
                    }
                }
                _ => {}
            }
        }
        stream.dict.remove(b"Filter");
        stream.dict.remove(b"DecodeParms");
        stream.set_content(content.encode()?);
    }
    Ok(())
}

// Encode `text` as big-endian 2-byte glyph IDs for an Identity-H composite
// font. Characters the font lacks fall back to glyph 0 (.notdef).
pub(crate) fn encode_text_gids(face: &Face, text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.chars().count() * 2);
    for ch in text.chars() {
        let gid = face.glyph_index(ch).unwrap_or(GlyphId(0)).0;
        out.push((gid >> 8) as u8);
        out.push((gid & 0xff) as u8);
    }
    out
}

// `encode_text_gids` that also records each glyph (and the character that chose it)
// on the font, so `finalize_font_subsets` knows what to keep. The codes it returns
// are the font's own glyph IDs; they are renumbered when the document is finalized.
pub(crate) fn encode_text_gids_for(ef: &EmbeddedFont, text: &str) -> Vec<u8> {
    let mut used = ef.used.borrow_mut();
    for ch in text.chars() {
        let gid = ef.face.glyph_index(ch).unwrap_or(GlyphId(0)).0;
        used.insert(gid, ch);
    }
    drop(used);
    encode_text_gids(&ef.face, text)
}

// The CID -> Unicode map, for copy-and-paste and for search in a reader. Built
// from what the cards drew, keyed by the subset's CIDs (what the content stream
// addresses after `remap_card_text`).
fn build_to_unicode_cmap(remapper: &GlyphRemapper, used: &BTreeMap<u16, char>) -> String {
    let entries: Vec<(u16, u32)> = used
        .iter()
        .filter_map(|(&old, &ch)| {
            let cid = remapper.get(old)?;
            (cid != 0).then_some((cid, ch as u32))
        })
        .collect();
    let mut body = String::new();
    // `bfchar` blocks are capped at 100 entries each.
    for chunk in entries.chunks(100) {
        body.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for &(gid, cp) in chunk {
            body.push_str(&format!("<{:04X}> <{}>\n", gid, utf16be_hex(cp)));
        }
        body.push_str("endbfchar\n");
    }

    format!(
        "/CIDInit /ProcSet findresource begin\n\
         12 dict begin\n\
         begincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n\
         /CMapType 2 def\n\
         1 begincodespacerange\n\
         <0000> <FFFF>\n\
         endcodespacerange\n\
         {body}endcmap\n\
         CMapName currentdict /CMap defineresource pop\n\
         end\n\
         end"
    )
}

fn utf16be_hex(cp: u32) -> String {
    let ch = char::from_u32(cp).unwrap_or('\u{FFFD}');
    let mut buf = [0u16; 2];
    let mut s = String::new();
    for unit in ch.encode_utf16(&mut buf) {
        s.push_str(&format!("{:04X}", unit));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    // A CFF-flavoured `.otf` (URW Nimbus Sans, 82 KB; GPL/AGPL with the font exception).
    const CFF_OTF: &[u8] = include_bytes!("assets/fonts/test/NimbusSans-Regular.otf");

    // One card-like Form XObject drawing `text` in `ef`, as `build_card_xobjects` writes it.
    fn card_with(doc: &mut Document, ef: &EmbeddedFont, text: &str) -> ObjectId {
        let gids = encode_text_gids_for(ef, text);
        let content = Content {
            operations: vec![
                lopdf::content::Operation::new("BT", vec![]),
                lopdf::content::Operation::new("Tf", vec![Object::Name(ef.resource_name.clone()), Object::Real(12.0)]),
                lopdf::content::Operation::new("Tj", vec![Object::String(gids, StringFormat::Hexadecimal)]),
                lopdf::content::Operation::new("ET", vec![]),
            ],
        };
        doc.add_object(Stream::new(Dictionary::new(), content.encode().unwrap()))
    }

    fn tj_codes(doc: &Document, id: ObjectId) -> Vec<u16> {
        let stream = doc.get_object(id).unwrap().as_stream().unwrap();
        let content = Content::decode(&stream.content).unwrap();
        let tj = content.operations.iter().find(|o| o.operator == "Tj").unwrap();
        match &tj.operands[0] {
            Object::String(b, _) => b.chunks(2).map(|p| (u16::from(p[0]) << 8) | u16::from(p[1])).collect(),
            _ => panic!("Tj operand is not a string"),
        }
    }

    #[test]
    fn encodes_romanian_diacritics_as_real_glyph_ids() {
        let face = Face::parse(MONTSERRAT_BOLD_TTF, 0).unwrap();
        for ch in ['ș', 'ț', 'ă', 'â', 'î'] {
            let bytes = encode_text_gids(&face, &ch.to_string());
            assert_eq!(bytes.len(), 2, "{ch}: one 2-byte glyph id");
            let gid = (u16::from(bytes[0]) << 8) | u16::from(bytes[1]);
            assert_ne!(gid, 0, "{ch} should resolve to a real glyph, not .notdef");
        }
    }

    #[test]
    fn subsets_a_truetype_font_and_renumbers_the_cards_text() {
        let mut doc = Document::with_version("1.5");
        let fonts = embed_fonts(&mut doc, &[MONTSERRAT_BOLD_TTF]).unwrap();
        let card = card_with(&mut doc, &fonts[0], "Ion Popescu ăâîșț");
        let original = tj_codes(&doc, card);
        finalize_font_subsets(&mut doc, &fonts, &[card]).unwrap();
        assert_eq!(doc.version, "1.5", "TrueType needs no newer PDF");

        // The strings were renumbered into the dense subset numbering...
        let codes = tj_codes(&doc, card);
        assert_ne!(codes, original);
        assert!(codes.iter().all(|&c| c != 0), "every used character kept its glyph");
        assert!(codes.iter().max().unwrap() < &40, "subset ids are dense");
        // ...and the embedded file is a small, parseable subset.
        let font = doc.get_object(fonts[0].font_id).unwrap().as_dict().unwrap();
        assert_eq!(font.get(b"Subtype").unwrap().as_name().unwrap(), b"Type0");
        assert_eq!(font.get(b"Encoding").unwrap().as_name().unwrap(), b"Identity-H");
        assert!(font.get(b"ToUnicode").is_ok(), "ToUnicode CMap should be present");
        let desc_id = font.get(b"DescendantFonts").unwrap().as_array().unwrap()[0].as_reference().unwrap();
        let cid = doc.get_object(desc_id).unwrap().as_dict().unwrap();
        assert_eq!(cid.get(b"Subtype").unwrap().as_name().unwrap(), b"CIDFontType2");
        assert_eq!(cid.get(b"CIDToGIDMap").unwrap().as_name().unwrap(), b"Identity");
        let fd_id = cid.get(b"FontDescriptor").unwrap().as_reference().unwrap();
        let fd = doc.get_object(fd_id).unwrap().as_dict().unwrap();
        let file_id = fd.get(b"FontFile2").unwrap().as_reference().unwrap();
        let bytes = doc.get_object(file_id).unwrap().as_stream().unwrap().decompressed_content().unwrap();
        assert!(bytes.len() < MONTSERRAT_BOLD_TTF.len() / 4, "subset must be far smaller than the source");
        Face::parse(&bytes, 0).expect("the subset must itself parse");
    }

    #[test]
    fn two_cards_share_one_numbering() {
        let mut doc = Document::with_version("1.5");
        let fonts = embed_fonts(&mut doc, &[MONTSERRAT_BOLD_TTF]).unwrap();
        let a = card_with(&mut doc, &fonts[0], "AB");
        let b = card_with(&mut doc, &fonts[0], "BA");
        finalize_font_subsets(&mut doc, &fonts, &[a, b]).unwrap();
        let (ca, cb) = (tj_codes(&doc, a), tj_codes(&doc, b));
        assert_eq!(ca[0], cb[1]);
        assert_eq!(ca[1], cb[0]);
        assert_ne!(ca[0], ca[1]);
    }

    #[test]
    fn cff_font_embeds_as_opentype_cidfonttype0_and_raises_the_pdf_version() {
        let mut doc = Document::with_version("1.5");
        let fonts = embed_fonts(&mut doc, &[CFF_OTF]).unwrap();
        let card = card_with(&mut doc, &fonts[0], "Ion Popescu ăâîșț");
        finalize_font_subsets(&mut doc, &fonts, &[card]).unwrap();
        assert_eq!(doc.version, "1.6");
        assert!(tj_codes(&doc, card).iter().all(|&c| c != 0), "ț and the rest resolve in the fixture");
        let font = doc.get_object(fonts[0].font_id).unwrap().as_dict().unwrap();
        let desc_id = font.get(b"DescendantFonts").unwrap().as_array().unwrap()[0].as_reference().unwrap();
        let cid = doc.get_object(desc_id).unwrap().as_dict().unwrap();
        assert_eq!(cid.get(b"Subtype").unwrap().as_name().unwrap(), b"CIDFontType0");
        assert!(cid.get(b"CIDToGIDMap").is_err(), "CIDToGIDMap belongs to CIDFontType2 only");
        let fd_id = cid.get(b"FontDescriptor").unwrap().as_reference().unwrap();
        let fd = doc.get_object(fd_id).unwrap().as_dict().unwrap();
        assert!(fd.get(b"FontFile2").is_err());
        let file_id = fd.get(b"FontFile3").unwrap().as_reference().unwrap();
        let file = doc.get_object(file_id).unwrap().as_stream().unwrap();
        assert_eq!(file.dict.get(b"Subtype").unwrap().as_name().unwrap(), b"OpenType");
        let bytes = file.decompressed_content().unwrap();
        assert_eq!(&bytes[..4], b"OTTO", "the subset keeps the OpenType wrapper");
        assert!(bytes.len() < CFF_OTF.len() / 2, "subset must be far smaller than the source");
        Face::parse(&bytes, 0).expect("the subset must itself parse");
    }
}
