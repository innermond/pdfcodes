pub(crate) mod barcode;
mod cards;
mod contour;
pub mod image_bg;
mod ocg;
mod overlay;
pub(crate) mod qr;
pub mod shapes;
pub(crate) mod symbol;

use lopdf::{Document, Object, Stream, Dictionary, content::{Operation, Content}};

use crate::color::TextColor;
use crate::fonts::{embed_fonts, finalize_font_subsets, MONTSERRAT_BOLD_TTF};
use crate::geometry::CardLayout;
use crate::measure::{measure_stroked_paths, PathMetrics};
use crate::options::Options;

// Extract the first CMYK or RGB stroke-color operator from a decoded content
// stream. Used to read the stroke color embedded by `build_shape_pdf` so the
// grid-lines contour mode can reuse it without an extra round-trip parameter.
fn extract_stroke_color(content_bytes: &[u8]) -> Option<TextColor> {
    let content = Content::decode(content_bytes).ok()?;
    for op in &content.operations {
        let f = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        match op.operator.as_str() {
            "K" if op.operands.len() == 4 =>
                return Some(TextColor::Cmyk(f(&op.operands[0]), f(&op.operands[1]), f(&op.operands[2]), f(&op.operands[3]))),
            "RG" if op.operands.len() == 3 =>
                return Some(TextColor::Rgb(f(&op.operands[0]), f(&op.operands[1]), f(&op.operands[2]))),
            _ => {}
        }
    }
    None
}

// Result of generating a PDF: the document bytes plus, when requested, the
// stroked-path measurements of the contour background (excluding the 3
// registration circles, which are added separately).
#[derive(Debug)]
pub struct GenerateOutput {
    pub pdf: Vec<u8>,
    pub cards_per_page: usize,
    pub path_length_per_card_mm: Option<f32>,
    pub path_length_total_mm: Option<f32>,
    pub node_count_per_card: Option<usize>,
    pub node_count_total: Option<usize>,
    pub sharp_turn_count_per_card: Option<usize>,
    pub sharp_turn_count_total: Option<usize>,
    pub time_cutting_per_card_s: Option<f32>,
    pub time_cutting_total_s: Option<f32>,
    // Number of text labels that exceeded the card width / safe area, and up to
    // a few distinct offending codes — for warning that some codes won't fit.
    pub text_overflow_count: usize,
    pub text_overflow_samples: Vec<String>,
    // Same, for symbols (QR or barcode) whose payload the symbology couldn't encode:
    // the symbol is left off the card and the row reported, rather than failing the
    // job. Each sample is the offending row paired with the reason it was refused.
    pub symbol_failure_count: usize,
    pub symbol_failure_samples: Vec<(String, String)>,
}

// Path-length/node/sharp-turn/cutting-time measurements derived from a
// single card's stroked paths, scaled to `total_cards` and combined with
// `num_pages` worth of machine preparation time.
struct CuttingMetrics {
    path_length_per_card_mm: f32,
    path_length_total_mm: f32,
    node_count_per_card: usize,
    node_count_total: usize,
    sharp_turn_count_per_card: usize,
    sharp_turn_count_total: usize,
    time_cutting_per_card_s: f32,
    time_cutting_total_s: f32,
}

// Number of card records in the CSV data, used to scale contour cutting-time
// estimates to the number of sheets that will actually be cut.
fn count_csv_records(csv_data: &str) -> usize {
    csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(csv_data.as_bytes())
        .records()
        .count()
}

// Combine per-card path metrics with the cutting-time options to estimate
// how long a cutting machine would take to process `total_cards` cards
// spread across `num_pages` pages (each page requiring
// `opts.preparation_time_s` to feed and register, and `cards_on_page - 1`
// non-cutting travel moves of `pitch_mm` between adjacent cards at
// `opts.travel_speed_mm_s`).
fn compute_cutting_metrics(pm: &PathMetrics, opts: &Options, total_cards: usize, num_pages: f32, pitch_mm: f32) -> CuttingMetrics {
    let per_card_mm = pm.length / crate::geometry::MM;
    let total_mm = per_card_mm * total_cards as f32;
    let per_card_cut_time = per_card_mm / opts.cutting_speed_mm_s + pm.sharp_turn_count as f32 * opts.corner_penalty_s;

    // One fewer travel move than there are cards on each page.
    let travel_segments = (total_cards as f32 - num_pages).max(0.0);
    let travel_time_total = travel_segments * pitch_mm / opts.travel_speed_mm_s;

    let total_time = total_cards as f32 * per_card_cut_time + num_pages * opts.preparation_time_s + travel_time_total;
    let per_card_time = if total_cards > 0 { total_time / total_cards as f32 } else { 0.0 };

    CuttingMetrics {
        path_length_per_card_mm: per_card_mm,
        path_length_total_mm: total_mm,
        node_count_per_card: pm.node_count,
        node_count_total: pm.node_count * total_cards,
        sharp_turn_count_per_card: pm.sharp_turn_count,
        sharp_turn_count_total: pm.sharp_turn_count * total_cards,
        time_cutting_per_card_s: per_card_time,
        time_cutting_total_s: total_time,
    }
}

// Grid-mode counterpart of `compute_cutting_metrics`. The optimized grid cuts
// shared lines once per *page*, so totals come from the page's line geometry
// (`GridPageMetrics`) times the number of full sheets, and the "per card"
// figures are those totals averaged over the cards. A partially-filled last
// sheet is a grid page too (its lines stop at the last card), so it is measured
// the same way — from its own line geometry, not by scaling a card outline.
fn compute_grid_cutting_metrics(
    grid: &contour::GridPageMetrics,
    // Line geometry of the partial last sheet, when the job leaves one.
    partial: Option<&contour::GridPageMetrics>,
    opts: &Options,
    total_cards: usize,
    layout: &CardLayout,
) -> CuttingMetrics {
    let cpp = layout.cards_per_page.max(1);
    // Mirrors which pages are emitted: only an explicit total (the web worker's
    // row count) gets the partial sheet; otherwise the full grid page is rerun
    // for every sheet, remainder included.
    let rem = if opts.contour_total_cards.is_some() { total_cards % cpp } else { 0 };
    let full_pages = if rem > 0 { total_cards / cpp } else { ((total_cards + cpp - 1) / cpp).max(1) };
    let num_pages = full_pages + usize::from(rem > 0);
    let partial = if rem > 0 { partial } else { None };

    let mm = crate::geometry::MM;
    let length_total_mm = full_pages as f32 * (grid.length / mm)
        + partial.map_or(0.0, |p| p.length / mm);
    let node_count_total = full_pages * grid.node_count + partial.map_or(0, |p| p.node_count);
    // Every cut is a straight two-node line on both kinds of page.
    let sharp_turn_count_total = 0;

    // Travel: the serpentine line walk on each page, full or partial.
    let travel_total_mm = full_pages as f32 * (grid.travel / mm)
        + partial.map_or(0.0, |p| p.travel / mm);

    let total_time = length_total_mm / opts.cutting_speed_mm_s
        + sharp_turn_count_total as f32 * opts.corner_penalty_s
        + num_pages as f32 * opts.preparation_time_s
        + travel_total_mm / opts.travel_speed_mm_s;

    let cards = total_cards.max(1) as f32;
    CuttingMetrics {
        path_length_per_card_mm: length_total_mm / cards,
        path_length_total_mm: length_total_mm,
        node_count_per_card: (node_count_total as f32 / cards).round() as usize,
        node_count_total,
        sharp_turn_count_per_card: (sharp_turn_count_total as f32 / cards).round() as usize,
        sharp_turn_count_total,
        time_cutting_per_card_s: total_time / cards,
        time_cutting_total_s: total_time,
    }
}

// Generate a print or contour PDF in memory.
//
// `csv_data` is the raw CSV text (one label per row); required unless
// `opts.contour` is set, in which case it is ignored. `background_bytes` is
// the source PDF whose first page is tiled across the host sheet.
// `contour_background_bytes` is required when `opts.combine` is set: its
// first page is drawn as a non-printable overlay layer on every print page,
// at the same grid positions, so print/contour alignment can be checked.
pub fn generate_pdf(csv_data: Option<&str>, background_bytes: &[u8], contour_background_bytes: Option<&[u8]>, opts: &Options) -> Result<GenerateOutput, Box<dyn std::error::Error>> {
    // Load background PDF
    let mut doc = Document::load_mem(background_bytes)?;

    // Get background page. `get_pages()` is keyed by 1-based page number, so a
    // multi-page upload can pick which page becomes the card; fall back to the
    // first page if the requested number is out of range.
    let pages = doc.get_pages();
    let bg_page_id = pages
        .get(&opts.background_page_number)
        .copied()
        .or_else(|| pages.values().next().copied())
        .ok_or("No pages in background PDF")?;
    let bg_page_id = &bg_page_id;
    let bg_page_obj = doc.get_object(*bg_page_id)?;
    let bg_page_dict = bg_page_obj.as_dict()?;
    let media_box_obj = bg_page_dict.get(b"MediaBox")?;
    let media_box_orig = media_box_obj.as_array()?.clone();

    let raw_w = match &media_box_orig[2] {
        Object::Integer(w) => *w as f32,
        Object::Real(w) => *w,
        _ => 595.0,
    };
    let raw_h = match &media_box_orig[3] {
        Object::Integer(h) => *h as f32,
        Object::Real(h) => *h,
        _ => 842.0,
    };

    // Fetch the page's content once (reused below as the XObject body). For a contour
    // job with "trim to path" on, shrink the reported size from the page MediaBox to
    // the tight bounding box of the drawn artwork and shift the content so that box
    // sits at the origin — so a cut line inside a whitespace-padded page is sized and
    // placed by the artwork, not the page. Falls back to the page size when nothing
    // paints (no vector geometry to bound).
    let raw_page_content = doc.get_page_content(*bg_page_id)?;
    let (raw_w, raw_h, raw_page_content) = if opts.contour && opts.contour_trim_to_path {
        match crate::measure::content_path_bbox(&raw_page_content) {
            Some((x0, y0, x1, y1)) if (x1 - x0) > 0.0 && (y1 - y0) > 0.0 => {
                let shifted = [
                    format!("q 1 0 0 1 {:.4} {:.4} cm\n", -x0, -y0).into_bytes(),
                    raw_page_content,
                    b"\nQ\n".to_vec(),
                ].concat();
                ((x1 - x0) as f32, (y1 - y0) as f32, shifted)
            }
            _ => (raw_w, raw_h, raw_page_content),
        }
    } else {
        (raw_w, raw_h, raw_page_content)
    };

    // Honor the page's /Rotate (clockwise, multiple of 90). A rotated page is
    // displayed with its dimensions swapped (for 90/270), so we bake the rotation
    // into the background XObject's content and report the *displayed* size — this
    // matches what the pdf.js preview shows (its viewport already applies /Rotate),
    // so a landscape-stored/portrait-displayed PDF no longer flips orientation.
    let page_rotate = match bg_page_dict.get(b"Rotate") {
        Ok(Object::Integer(r)) => *r,
        _ => 0,
    };
    // Combine the page's intrinsic rotation with any extra rotation the user
    // applied in the UI, normalized to 0/90/180/270.
    let rotate = (((page_rotate + opts.background_rotation) % 360) + 360) % 360;
    let (orig_w, orig_h, rotate_prefix): (f32, f32, Vec<u8>) = match rotate {
        90 => (raw_h, raw_w, format!("0 -1 1 0 0 {raw_w:.4} cm\n").into_bytes()),
        180 => (raw_w, raw_h, format!("-1 0 0 -1 {raw_w:.4} {raw_h:.4} cm\n").into_bytes()),
        270 => (raw_h, raw_w, format!("0 1 -1 0 {raw_h:.4} 0 cm\n").into_bytes()),
        _ => (raw_w, raw_h, Vec::new()),
    };

    // Mirror the (already-oriented) page within its orig_w x orig_h box. This `cm`
    // sits *before* the rotation one in the stream, so it's the outer transform —
    // it flips the rotated result, matching the pdf.js preview (which flips the
    // rendered raster). Nothing to flip when neither axis is set.
    let flip_prefix: Vec<u8> = match (opts.background_flip_x, opts.background_flip_y) {
        (true, true) => format!("-1 0 0 -1 {orig_w:.4} {orig_h:.4} cm\n").into_bytes(),
        (true, false) => format!("-1 0 0 1 {orig_w:.4} 0 cm\n").into_bytes(),
        (false, true) => format!("1 0 0 -1 0 {orig_h:.4} cm\n").into_bytes(),
        (false, false) => Vec::new(),
    };

    // Get background content bytes for XObject, with the page rotation + flip baked
    // in (wrapped in q/Q so the transform doesn't leak into anything appended later).
    let bg_content_bytes_raw = if rotate_prefix.is_empty() && flip_prefix.is_empty() {
        raw_page_content
    } else {
        [b"q\n".to_vec(), flip_prefix, rotate_prefix, raw_page_content, b"\nQ\n".to_vec()].concat()
    };

    // Apply user-specified card dimensions via a PDF `cm` scale transform.
    // This rescales the background content without rasterization; the BBox
    // and grid layout then use the target size so codes land correctly.
    let (card_w, card_h, bg_content_bytes) = match (opts.card_width_mm, opts.card_height_mm) {
        (Some(tw_mm), Some(th_mm)) if tw_mm > 0.0 && th_mm > 0.0 => {
            let target_w = tw_mm * crate::geometry::MM;
            let target_h = th_mm * crate::geometry::MM;
            if (target_w - orig_w).abs() > 0.1 || (target_h - orig_h).abs() > 0.1 {
                let sx = target_w / orig_w;
                let sy = target_h / orig_h;
                let prefix = format!("q {sx:.6} 0 0 {sy:.6} 0 0 cm\n").into_bytes();
                let content = [prefix, bg_content_bytes_raw, b"\nQ".to_vec()].concat();
                (target_w, target_h, content)
            } else {
                (orig_w, orig_h, bg_content_bytes_raw)
            }
        }
        _ => (orig_w, orig_h, bg_content_bytes_raw),
    };

    // For the standalone cut, a free spin must not clip the outline: bake the spin
    // (about the box center) into the content, keep the exact rotated equivalent of
    // the old box clip (a `W n` clip of the un-spun box, so junk outside the contour
    // page still can't leak), and re-origin to the spun contour's *display footprint*
    // — web-computed (`contour_footprint_*_mm`, tight to the actual outline), falling
    // back to the spun box rectangle's bbox. The footprint becomes the card box, so
    // the cut page/cells match the minimal print window (which the web also sizes to
    // the footprint) and the placement offsets (footprint-origin based) line up with
    // the preview. The print background instead keeps the clip-to-card spin below.
    let mut spin_form_bbox: Option<(f32, f32, f32, f32)> = None;
    let (card_w, card_h, bg_content_bytes) = match (opts.contour && opts.background_spin_deg != 0.0)
        .then(|| crate::geometry::word_transform(opts.background_spin_deg, false, false, card_w / 2.0, card_h / 2.0))
        .flatten()
    {
        Some(m) => {
            let (bx0, by0, bx1, by1) = crate::geometry::rect_transform_bbox(&m, card_w, card_h);
            let (fl, fb, fw, fh) = match (opts.contour_footprint_left_mm, opts.contour_footprint_bottom_mm, opts.contour_footprint_width_mm, opts.contour_footprint_height_mm) {
                (Some(l), Some(b), Some(w), Some(h)) if w > 0.0 && h > 0.0 => {
                    let mm = crate::geometry::MM;
                    (l * mm, b * mm, w * mm, h * mm)
                }
                _ => (bx0, by0, bx1 - bx0, by1 - by0),
            };
            let content = [
                format!("q 1 0 0 1 {:.4} {:.4} cm\n", -fl, -fb).into_bytes(),
                format!("q {:.6} {:.6} {:.6} {:.6} {:.4} {:.4} cm\n", m[0], m[1], m[2], m[3], m[4], m[5]).into_bytes(),
                format!("0 0 {card_w:.4} {card_h:.4} re W n\n").into_bytes(),
                bg_content_bytes,
                b"\nQ\nQ".to_vec(),
            ].concat();
            // The Form BBox must cover both the footprint box and the whole spun
            // rectangle (the stroke can overhang the tight footprint), re-origined.
            spin_form_bbox = Some((
                (bx0 - fl).min(0.0),
                (by0 - fb).min(0.0),
                (bx1 - fl).max(fw),
                (by1 - fb).max(fh),
            ));
            (fw, fh, content)
        }
        None => (card_w, card_h, bg_content_bytes),
    };

    // Compute grid layout on the host page.
    let layout = CardLayout::compute(card_w, card_h, opts);

    // Create Form XObject for background
    let mut bg_xobj_dict = Dictionary::new();
    bg_xobj_dict.set("Type", Object::Name(b"XObject".to_vec()));
    bg_xobj_dict.set("Subtype", Object::Name(b"Form".to_vec()));
    // A spun cut's BBox is the spun rectangle's extent (the baked `W n` clip does the
    // precise clipping), so the outline the spin pushes past the footprint box — e.g.
    // the stroke overhang — isn't shaved off by the BBox.
    let bg_bbox = match spin_form_bbox {
        Some((x0, y0, x1, y1)) => vec![Object::Real(x0), Object::Real(y0), Object::Real(x1), Object::Real(y1)],
        None => layout.card_box.clone(),
    };
    bg_xobj_dict.set("BBox", Object::Array(bg_bbox));
    if let Ok(resources) = bg_page_dict.get(b"Resources") {
        bg_xobj_dict.set("Resources", resources.clone());
    }
    // Pan the drawn background within the card: an outer translate in card space,
    // so it's applied on top of the rotate/flip/scale already baked in. The Form's
    // BBox (card_box) clips whatever slides past the edge, leaving the vacated area
    // transparent. Only the drawn copy is offset — the `bg_content_bytes` used below
    // for path measurement / keep-region stays put, so the cut geometry is unaffected.
    // Compose the free spin (about the card center) and the pan translate as outer
    // transforms on the drawn background. Pan is outermost so it shifts the spun result;
    // corners the spin/pan push past the card edge are clipped by the Form BBox below.
    let mut transform: Vec<u8> = Vec::new();
    if opts.background_offset_x_mm != 0.0 || opts.background_offset_y_mm != 0.0 {
        let ox = opts.background_offset_x_mm * crate::geometry::MM;
        let oy = opts.background_offset_y_mm * crate::geometry::MM;
        transform.extend_from_slice(format!("1 0 0 1 {ox:.4} {oy:.4} cm\n").as_bytes());
    }
    // The cut job's spin is already baked into `bg_content_bytes` above (footprint
    // re-origin); only the print background spins here, clipped to the card.
    if opts.background_spin_deg != 0.0 && !opts.contour {
        if let Some(m) = crate::geometry::word_transform(opts.background_spin_deg, false, false, card_w / 2.0, card_h / 2.0) {
            transform.extend_from_slice(format!("{:.6} {:.6} {:.6} {:.6} {:.4} {:.4} cm\n", m[0], m[1], m[2], m[3], m[4], m[5]).as_bytes());
        }
    }
    let panned_bg = if transform.is_empty() {
        bg_content_bytes.clone()
    } else {
        [b"q\n".to_vec(), transform, bg_content_bytes.clone(), b"\nQ".to_vec()].concat()
    };
    // Optional solid backdrop painted behind the (possibly panned) background, filling
    // the whole card so the zones a pan vacates — and any transparent pixels of the
    // background — show this color instead of nothing. Clipped to the card by the BBox.
    let backdrop_prefix: Vec<u8> = match opts.background_backdrop_color {
        Some(TextColor::Rgb(r, g, b)) => format!("q {r:.4} {g:.4} {b:.4} rg 0 0 {card_w:.4} {card_h:.4} re f Q\n").into_bytes(),
        Some(TextColor::Cmyk(c, m, y, k)) => format!("q {c:.4} {m:.4} {y:.4} {k:.4} k 0 0 {card_w:.4} {card_h:.4} re f Q\n").into_bytes(),
        None => Vec::new(),
    };
    let bg_form_content = [backdrop_prefix, panned_bg].concat();
    let bg_form = Stream::new(bg_xobj_dict, bg_form_content);
    let bg_form_id = doc.add_object(bg_form);

    // Get pages root
    let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
    let catalog = doc.get_object(catalog_id)?;
    let pages_id = catalog.as_dict()?.get(b"Pages").unwrap().as_reference()?;

    // Remove all of the source PDF's original pages from the page tree. The
    // chosen page's content is now reused as the BG XObject on every generated
    // card; the *other* pages of a multi-page background upload (e.g. a print
    // PDF that carries its cut outline on a separate page) must not leak into
    // the output as stray pages — so drop them all, not just the selected one.
    // The root's Kids is cleared outright rather than filtered: a retain()
    // keyed on leaf page ids leaves any intermediate `/Type /Pages` node in
    // place (a background with enough pages to have a balanced tree has
    // these), dangling once its own leaf children are deleted below —
    // surfacing as stray empty, zero-dimension pages.
    let original_page_ids: std::collections::HashSet<lopdf::ObjectId> =
        pages.values().copied().collect();
    {
        let pages_obj = doc.get_object(pages_id)?;
        let pages_dict_orig = pages_obj.as_dict()?;
        let mut pages_dict = pages_dict_orig.clone();
        pages_dict.set("Kids", Object::Array(vec![]));
        pages_dict.set("Count", Object::Integer(0));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
    }
    for id in &original_page_ids {
        doc.objects.remove(id);
    }

    // If requested, lay out a single host page using the grid (same
    // dimensions, offsets and registration circles), with every cell showing
    // just the background and no label text.
    if opts.contour {
        // Lay the cut page's grid out at a "canvas" size instead of the drawn
        // Form's own (native) size — the Form itself always keeps its native
        // size; only cell positions use the canvas. Two independent uses:
        //  - no-cut: canvas = the print background's card size, contour offset
        //    within it via `contour_offset_*_mm` (explicit placement).
        //  - the multi-cell grid: "Redesenează" can shrink/grow the drawn Form
        //    away from its pre-redraw nominal size; pinning the grid pitch to
        //    that native size would silently change cell spacing out from
        //    under the print job's own (redraw-unaffected) pitch, so the web
        //    sends the pre-redraw nominal size as the canvas instead, and the
        //    Form is centered in each now larger/smaller cell below.
        let (layout, canvas_w, canvas_h) = match (opts.contour_canvas_width_mm, opts.contour_canvas_height_mm) {
            (Some(cw), Some(ch)) if cw > 0.0 && ch > 0.0 => (
                CardLayout::compute(cw * crate::geometry::MM, ch * crate::geometry::MM, opts),
                cw * crate::geometry::MM,
                ch * crate::geometry::MM,
            ),
            _ => (layout, card_w, card_h),
        };
        // Center the drawn Form within its canvas cell. No-cut already carries
        // an explicit placement via `contour_offset_*_mm`, so it opts out of
        // auto-centering (0 delta) — adding one would double up with it.
        let (center_dx, center_dy) = if opts.no_cut {
            (0.0, 0.0)
        } else {
            ((canvas_w - card_w) / 2.0, (canvas_h - card_h) / 2.0)
        };
        let offset_x = opts.contour_offset_x_mm * crate::geometry::MM + center_dx;
        let offset_y = opts.contour_offset_y_mm * crate::geometry::MM + center_dy;

        // Total cards the print job will emit: the explicit option wins (the web worker
        // passes the effective row count), else the CSV record count, else a full page.
        // Drives both the cutting-time metrics and the extra last-page contour below.
        let total_cards = opts.contour_total_cards
            .or_else(|| csv_data.map(count_csv_records))
            .unwrap_or(layout.cards_per_page);

        let cutting_metrics = if opts.measure_paths {
            if opts.contour_as_grid {
                // The grid page shares cut lines between neighbouring cards, so its
                // totals come from the page's drawn line geometry, not from scaling
                // one card's outline. The partially-filled last sheet emitted below is
                // a grid page as well, so it is measured from its own line geometry.
                let grid = contour::grid_page_metrics(&layout, layout.cards_per_page, offset_x, offset_y);
                let cpp = layout.cards_per_page.max(1);
                let partial = opts.contour_total_cards
                    .map(|_| total_cards % cpp)
                    .filter(|&rem| rem > 0)
                    .map(|rem| contour::grid_page_metrics(&layout, rem, offset_x, offset_y));
                Some(compute_grid_cutting_metrics(&grid, partial.as_ref(), opts, total_cards, &layout))
            } else {
                let path_metrics = measure_stroked_paths(&bg_content_bytes)?;
                // The contour PDF is a single sheet, but the cutting machine
                // will run it once per sheet needed to cover every CSV record.
                let num_pages = (total_cards as f32 / layout.cards_per_page as f32).ceil().max(1.0);
                Some(compute_cutting_metrics(&path_metrics, opts, total_cards, num_pages, layout.pitch_mm()))
            }
        } else {
            None
        };

        // Pages to emit. Normally one full-grid page (reused for every printed sheet).
        // When the print job's row count is known and its last sheet is only partially
        // filled, add — or, if the whole job is a single partial sheet, substitute — a
        // page whose cut paths cover only the cards that exist on that last sheet, so the
        // cutter doesn't trace empty cells. `rem` cells fill the last sheet row-major.
        let cpp = layout.cards_per_page;
        let rem = if cpp > 0 { total_cards % cpp } else { 0 };
        let has_full_sheet = opts.contour_total_cards.is_none() || total_cards > cpp || rem == 0;

        let mut page_ids: Vec<lopdf::ObjectId> = Vec::new();
        if has_full_sheet {
            let page_id = if opts.contour_as_grid {
                let stroke = extract_stroke_color(&bg_content_bytes)
                    .unwrap_or(TextColor::Cmyk(0.0, 0.0, 0.0, 1.0));
                contour::build_grid_contour_page(&mut doc, pages_id, catalog_id, &layout, stroke, layout.cards_per_page, !opts.no_circles, offset_x, offset_y)?
            } else {
                contour::build_contour_page(&mut doc, pages_id, catalog_id, bg_form_id, &layout, !opts.no_circles, offset_x, offset_y)?
            };
            page_ids.push(page_id);
        }
        if opts.contour_total_cards.is_some() && rem > 0 {
            // The partial sheet gets the same treatment as a full one: in grid mode its
            // cut lines are shared between neighbouring cards too (and extended past the
            // outermost card), so it isn't a set of overlapping per-card rectangles.
            let partial = if opts.contour_as_grid {
                let stroke = extract_stroke_color(&bg_content_bytes)
                    .unwrap_or(TextColor::Cmyk(0.0, 0.0, 0.0, 1.0));
                contour::build_grid_contour_page(&mut doc, pages_id, catalog_id, &layout, stroke, rem, !opts.no_circles, offset_x, offset_y)?
            } else {
                contour::build_partial_contour_page(&mut doc, pages_id, catalog_id, bg_form_id, &layout, rem, !opts.no_circles, offset_x, offset_y)?
            };
            page_ids.push(partial);
        }

        let count = page_ids.len() as i64;
        let pages_obj = doc.get_object(pages_id)?;
        let pages_dict_orig = pages_obj.as_dict()?;
        let mut kids = pages_dict_orig.get(b"Kids").unwrap().as_array()?.clone();
        kids.extend(page_ids.into_iter().map(Object::Reference));
        let mut pages_dict = pages_dict_orig.clone();
        pages_dict.set("Kids", Object::Array(kids));
        pages_dict.set("Count", Object::Integer(count));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));

        let mut pdf = Vec::new();
        doc.save_to(&mut pdf)?;
        return Ok(GenerateOutput {
            pdf,
            cards_per_page: layout.cards_per_page,
            path_length_per_card_mm: cutting_metrics.as_ref().map(|m| m.path_length_per_card_mm),
            path_length_total_mm: cutting_metrics.as_ref().map(|m| m.path_length_total_mm),
            node_count_per_card: cutting_metrics.as_ref().map(|m| m.node_count_per_card),
            node_count_total: cutting_metrics.as_ref().map(|m| m.node_count_total),
            sharp_turn_count_per_card: cutting_metrics.as_ref().map(|m| m.sharp_turn_count_per_card),
            sharp_turn_count_total: cutting_metrics.as_ref().map(|m| m.sharp_turn_count_total),
            time_cutting_per_card_s: cutting_metrics.as_ref().map(|m| m.time_cutting_per_card_s),
            time_cutting_total_s: cutting_metrics.as_ref().map(|m| m.time_cutting_total_s),
            // Contour PDFs contain no text, so nothing can overflow.
            text_overflow_count: 0,
            text_overflow_samples: Vec::new(),
            symbol_failure_count: 0,
            symbol_failure_samples: Vec::new(),
        });
    }

    // Contour PDFs contain no text — skip font embedding entirely so they
    // stay small and import cleanly into cutting-software (Inkscape, etc.).
    // Fonts are only needed for the print path below.
    let font_bytes_list: Vec<&[u8]> = if opts.font_data.is_empty() {
        vec![MONTSERRAT_BOLD_TTF]
    } else {
        opts.font_data.iter().map(|v| v.as_slice()).collect()
    };
    let embedded_fonts = embed_fonts(&mut doc, &font_bytes_list)?;

    // Load CSV
    let csv_data = csv_data.ok_or("csv data is required unless contour is set")?;
    let (card_ids, text_overflow) = cards::build_card_xobjects(&mut doc, csv_data, opts, &embedded_fonts, &layout, &[bg_form_id])?;
    finalize_font_subsets(&mut doc, &embedded_fonts, &card_ids)?;

    // "Minimal" mode: tile the host page with contour-box cells and crop each card's
    // full-size content down to the contour window, so the page shrinks to the contour
    // instead of the background. The card XObjects (built above with the full-background
    // `layout`) keep their text positions; only the tiling layout and a per-card
    // clip+shift change. The crop origin within the background frame is the contour
    // offset. `None` keeps the current full-background tiling (no behavior change).
    let minimal_box = match (opts.minimal, opts.minimal_width_mm, opts.minimal_height_mm) {
        (true, Some(mw), Some(mh)) if mw > 0.0 && mh > 0.0 => {
            Some((mw * crate::geometry::MM, mh * crate::geometry::MM))
        }
        _ => None,
    };
    // "Minimal" bleed: extend the cropped background by 0.5·Decalaj on *every* side (a full
    // Decalaj total per axis, the page gutter clamped ≥0), keeping the contour the same size and
    // centred — a contour on a larger background. Two neighbours each contribute half the gap and
    // together fill it edge-to-edge; edge cards gain the same margin, so the page grows outward by
    // 0.5·Decalaj per outer side. The tiling gutter drops to 0 because the whole gap now lives
    // inside the enlarged cell, so the contour pitch (mw + Decalaj) — and thus print/cut
    // alignment — is unchanged; `bleed = 0` reproduces the tight crop.
    let bleed_x = opts.offset_x_mm.max(0.0) * crate::geometry::MM;
    let bleed_y = opts.offset_y_mm.max(0.0) * crate::geometry::MM;
    let minimal_layout = minimal_box.map(|(mw, mh)| {
        let tile_opts = Options {
            offset_x_mm: 0.0,
            offset_y_mm: 0.0,
            ..opts.clone()
        };
        CardLayout::compute(mw + bleed_x, mh + bleed_y, &tile_opts)
    });
    let tile_layout: &CardLayout = minimal_layout.as_ref().unwrap_or(&layout);
    let crop_off_x = opts.contour_offset_x_mm * crate::geometry::MM;
    let crop_off_y = opts.contour_offset_y_mm * crate::geometry::MM;

    // If requested, build a non-printable overlay layer showing the contour grid
    // (background tiles, plus the registration circles only when the cut sheet draws
    // them too) at the same positions as the print grid, so print/contour alignment
    // can be checked visually.
    let overlay = if opts.combine {
        let contour_bytes = contour_background_bytes.ok_or("--combineb requires a contour background PDF")?;
        // In minimal mode the page is cropped to the contour window and the contour is
        // centred in the (bleed-)enlarged cell, so the overlay contour sits at bleed/2 —
        // not at the in-background offset (and at the cell origin when there's no bleed).
        let (offset_x, offset_y) = if minimal_box.is_some() {
            (bleed_x / 2.0, bleed_y / 2.0)
        } else {
            (opts.contour_offset_x_mm * crate::geometry::MM, opts.contour_offset_y_mm * crate::geometry::MM)
        };
        // Cells the last (partial) print sheet fills, so `build_overlay` can also build a
        // partial overlay for it. Batches are page-aligned, so this call's `card_ids`
        // remainder is the true partial count of the last page in this PDF.
        let cpp = tile_layout.cards_per_page;
        let last_len = if card_ids.is_empty() { 0 } else {
            let r = card_ids.len() % cpp;
            if r == 0 { cpp } else { r }
        };
        let partial_cells = (last_len > 0 && last_len < cpp).then_some(last_len);
        let spin_footprint = match (opts.contour_footprint_left_mm, opts.contour_footprint_bottom_mm, opts.contour_footprint_width_mm, opts.contour_footprint_height_mm) {
            (Some(l), Some(b), Some(w), Some(h)) => Some((l, b, w, h)),
            _ => None,
        };
        Some(overlay::build_overlay(&mut doc, contour_bytes, catalog_id, tile_layout, opts.contour_page_number, offset_x, offset_y, opts.contour_rotation, opts.contour_spin_deg, spin_footprint, opts.contour_target_width_mm, opts.contour_target_height_mm, opts.contour_trim_to_path, partial_cells, !opts.no_circles)?)
    } else {
        None
    };

    // Lay out card XObjects on host pages.
    for chunk in card_ids.chunks(tile_layout.cards_per_page) {
        let mut operations = Vec::new();
        let mut xobjects = Dictionary::new();

        for (i, card_id) in chunk.iter().enumerate() {
            let (x, y) = tile_layout.position(i);

            let name = format!("C{}", i);
            operations.push(Operation::new("q", vec![]));
            operations.push(Operation::new("cm", vec![
                Object::Real(1.0), Object::Real(0.0),
                Object::Real(0.0), Object::Real(1.0),
                Object::Real(x), Object::Real(y),
            ]));
            if let Some((mw, mh)) = minimal_box {
                // Clip to the (bleed-)enlarged cell, then shift the full-size card so its
                // contour window lands centred (bleed/2 of background on each side).
                operations.push(Operation::new("re", vec![
                    Object::Real(0.0), Object::Real(0.0), Object::Real(mw + bleed_x), Object::Real(mh + bleed_y),
                ]));
                operations.push(Operation::new("W", vec![]));
                operations.push(Operation::new("n", vec![]));
                operations.push(Operation::new("cm", vec![
                    Object::Real(1.0), Object::Real(0.0),
                    Object::Real(0.0), Object::Real(1.0),
                    Object::Real(bleed_x / 2.0 - crop_off_x), Object::Real(bleed_y / 2.0 - crop_off_y),
                ]));
            }
            operations.push(Operation::new("Do", vec![Object::Name(name.clone().into_bytes())]));
            operations.push(Operation::new("Q", vec![]));

            xobjects.set(name, Object::Reference(*card_id));
        }

        operations.extend(tile_layout.registration_circles());

        let mut properties = Dictionary::new();
        if let Some((full_id, partial_id, ocg_id)) = overlay {
            // Only the last chunk can be partial; use the partial overlay there so the
            // last print page's alignment view shows just the cards that exist.
            let overlay_id = if chunk.len() < tile_layout.cards_per_page {
                partial_id.unwrap_or(full_id)
            } else {
                full_id
            };
            xobjects.set("OV", Object::Reference(overlay_id));
            properties.set("MC0", Object::Reference(ocg_id));

            operations.push(Operation::new("q", vec![]));
            operations.push(Operation::new("BDC", vec![Object::Name(b"OC".to_vec()), Object::Name(b"MC0".to_vec())]));
            operations.push(Operation::new("Do", vec![Object::Name(b"OV".to_vec())]));
            operations.push(Operation::new("EMC", vec![]));
            operations.push(Operation::new("Q", vec![]));
        }

        let content = Content { operations };
        let content_data = content.encode()?;
        let content_stream = Stream::new(Dictionary::new(), content_data);
        let content_id = doc.add_object(content_stream);

        let mut page_dict = Dictionary::new();
        page_dict.set("Type", Object::Name(b"Page".to_vec()));
        page_dict.set("Parent", Object::Reference(pages_id));
        page_dict.set("MediaBox", Object::Array(tile_layout.host_box.clone()));
        page_dict.set("Contents", Object::Reference(content_id));
        page_dict.set("Resources", Object::Dictionary({
            let mut res = Dictionary::new();
            res.set("XObject", Object::Dictionary(xobjects));
            if !properties.is_empty() {
                res.set("Properties", Object::Dictionary(properties));
            }
            res
        }));

        let page_id = doc.add_object(Object::Dictionary(page_dict));

        // Add to pages tree
        let pages_obj = doc.get_object(pages_id)?;
        let pages_dict_orig = pages_obj.as_dict()?;
        let mut kids = pages_dict_orig.get(b"Kids").unwrap().as_array()?.clone();
        kids.push(Object::Reference(page_id));
        let count = pages_dict_orig.get(b"Count").unwrap().as_i64().unwrap_or(0) + 1;
        let mut pages_dict = pages_dict_orig.clone();
        pages_dict.set("Kids", Object::Array(kids));
        pages_dict.set("Count", Object::Integer(count));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
    }

    // "Neimprimabil": wrap every page in the view-only layer (the contour PDF, which a
    // cutter has to be able to use, returned earlier).
    if opts.unprintable {
        ocg::make_unprintable(&mut doc, catalog_id)?;
    }

    // Save
    let mut pdf = Vec::new();
    doc.save_to(&mut pdf)?;

    // Cutting-time and path metrics describe the contour/cut-lines PDF, not
    // the print sheet, so the print branch never reports them.
    Ok(GenerateOutput {
        pdf,
        cards_per_page: tile_layout.cards_per_page,
        path_length_per_card_mm: None,
        path_length_total_mm: None,
        node_count_per_card: None,
        node_count_total: None,
        sharp_turn_count_per_card: None,
        sharp_turn_count_total: None,
        time_cutting_per_card_s: None,
        time_cutting_total_s: None,
        text_overflow_count: text_overflow.count,
        text_overflow_samples: text_overflow.samples,
        symbol_failure_count: text_overflow.symbol_failure_count,
        symbol_failure_samples: text_overflow.symbol_failures,
    })
}

// Multi-page variant of `generate_pdf`: for a background PDF with more than
// one page, when the caller opts in, run the entire single-page pipeline
// once per background page (1..=page_count) — same CSV/options each time,
// only `background_page_number` varies — then concatenate all runs' output
// pages into one combined document (all of run 1's sheets, then all of run
// 2's, etc; never round-robin/cycled per CSV row). Background-PDF-only:
// `contour_background_bytes`/`opts.contour_page_number` pass through
// unchanged to every run.
pub fn generate_pdf_multi_background(csv_data: Option<&str>, background_bytes: &[u8], contour_background_bytes: Option<&[u8]>, opts: &Options) -> Result<GenerateOutput, Box<dyn std::error::Error>> {
    let page_count = Document::load_mem(background_bytes)?.get_pages().len() as u32;
    if page_count <= 1 {
        return generate_pdf(csv_data, background_bytes, contour_background_bytes, opts);
    }

    let mut combined = Document::with_version("1.5");
    {
        let pages_id = combined.new_object_id();
        let mut pages_dict = Dictionary::new();
        pages_dict.set("Type", Object::Name(b"Pages".to_vec()));
        pages_dict.set("Kids", Object::Array(vec![]));
        pages_dict.set("Count", Object::Integer(0));
        combined.objects.insert(pages_id, Object::Dictionary(pages_dict));

        let mut catalog_dict = Dictionary::new();
        catalog_dict.set("Type", Object::Name(b"Catalog".to_vec()));
        catalog_dict.set("Pages", Object::Reference(pages_id));
        let catalog_id = combined.add_object(Object::Dictionary(catalog_dict));
        combined.trailer.set("Root", Object::Reference(catalog_id));
    }

    let mut cards_per_page = 0usize;
    let mut text_overflow_count = 0usize;
    let mut text_overflow_samples = Vec::new();
    let mut symbol_failure_count = 0usize;
    let mut symbol_failure_samples = Vec::new();
    let mut seen_overflow = std::collections::HashSet::new();
    let mut seen_symbol_failure = std::collections::HashSet::new();

    for page_num in 1..=page_count {
        // The view-only layer is applied once to the joined document below, not per run
        // (`append_pages` doesn't carry the catalog's OCProperties over).
        let run_opts = Options { background_page_number: page_num, unprintable: false, ..opts.clone() };
        let out = generate_pdf(csv_data, background_bytes, contour_background_bytes, &run_opts)?;

        if page_num == 1 {
            cards_per_page = out.cards_per_page;
        }
        text_overflow_count += out.text_overflow_count;
        for s in out.text_overflow_samples {
            if seen_overflow.insert(s.clone()) { text_overflow_samples.push(s); }
        }
        symbol_failure_count += out.symbol_failure_count;
        for s in out.symbol_failure_samples {
            if seen_symbol_failure.insert(s.clone()) { symbol_failure_samples.push(s); }
        }

        let run_doc = Document::load_mem(&out.pdf)?;
        // A CFF font in a run needs the joined file to say PDF 1.6 too.
        if run_doc.version > combined.version {
            combined.version = run_doc.version.clone();
        }
        crate::pdf_import::append_pages(&mut combined, &run_doc)?;
    }

    if opts.unprintable && !opts.contour {
        let combined_catalog_id = combined.trailer.get(b"Root")?.as_reference()?;
        ocg::make_unprintable(&mut combined, combined_catalog_id)?;
    }

    let mut pdf = Vec::new();
    combined.save_to(&mut pdf)?;

    Ok(GenerateOutput {
        pdf,
        cards_per_page,
        path_length_per_card_mm: None,
        path_length_total_mm: None,
        node_count_per_card: None,
        node_count_total: None,
        sharp_turn_count_per_card: None,
        sharp_turn_count_total: None,
        time_cutting_per_card_s: None,
        time_cutting_total_s: None,
        text_overflow_count,
        text_overflow_samples,
        symbol_failure_count,
        symbol_failure_samples,
    })
}

// Resolve one background page's oriented (rotated/flipped) content and its
// natural displayed size, honoring `opts.background_rotation`/`_flip_x`/`_flip_y`.
// Shared sizing step of `build_sequential_bg_form` below, split out so the
// reference page can be measured (to pick the shared grid footprint) without
// building its Form XObject twice.
fn oriented_page_content(doc: &Document, page_id: lopdf::ObjectId, opts: &Options) -> Result<(f32, f32, Vec<u8>, Dictionary), Box<dyn std::error::Error>> {
    let page_obj = doc.get_object(page_id)?;
    let page_dict = page_obj.as_dict()?.clone();
    let media_box = page_dict.get(b"MediaBox")?.as_array()?.clone();

    let raw_w = match &media_box[2] { Object::Integer(w) => *w as f32, Object::Real(w) => *w, _ => 595.0 };
    let raw_h = match &media_box[3] { Object::Integer(h) => *h as f32, Object::Real(h) => *h, _ => 842.0 };
    let raw_page_content = doc.get_page_content(page_id)?;

    let page_rotate = match page_dict.get(b"Rotate") { Ok(Object::Integer(r)) => *r, _ => 0 };
    let rotate = (((page_rotate + opts.background_rotation) % 360) + 360) % 360;
    let (orig_w, orig_h, rotate_prefix): (f32, f32, Vec<u8>) = match rotate {
        90 => (raw_h, raw_w, format!("0 -1 1 0 0 {raw_w:.4} cm\n").into_bytes()),
        180 => (raw_w, raw_h, format!("-1 0 0 -1 {raw_w:.4} {raw_h:.4} cm\n").into_bytes()),
        270 => (raw_h, raw_w, format!("0 1 -1 0 {raw_h:.4} 0 cm\n").into_bytes()),
        _ => (raw_w, raw_h, Vec::new()),
    };

    let flip_prefix: Vec<u8> = match (opts.background_flip_x, opts.background_flip_y) {
        (true, true) => format!("-1 0 0 -1 {orig_w:.4} {orig_h:.4} cm\n").into_bytes(),
        (true, false) => format!("-1 0 0 1 {orig_w:.4} 0 cm\n").into_bytes(),
        (false, true) => format!("1 0 0 -1 0 {orig_h:.4} cm\n").into_bytes(),
        (false, false) => Vec::new(),
    };

    let content = if rotate_prefix.is_empty() && flip_prefix.is_empty() {
        raw_page_content
    } else {
        [b"q\n".to_vec(), flip_prefix, rotate_prefix, raw_page_content, b"\nQ\n".to_vec()].concat()
    };

    Ok((orig_w, orig_h, content, page_dict))
}

// Build one page's background Form XObject for `generate_pdf_sequential_background`.
// A print-only counterpart of `generate_pdf`'s own background construction
// (rotate/flip/scale-to-target/pan/spin/backdrop) — the contour-only branches
// there (trim-to-path, the spun cut's footprint re-origin) never apply here
// since this path never runs with `opts.contour` set. The page is always
// scaled to `(target_w, target_h)` — the shared grid's card size — so every
// page in a sequential job lands on one uniform card footprint, regardless of
// its own native size.
fn build_sequential_bg_form(doc: &mut Document, page_id: lopdf::ObjectId, opts: &Options, layout: &CardLayout, target_w: f32, target_h: f32) -> Result<lopdf::ObjectId, Box<dyn std::error::Error>> {
    let (orig_w, orig_h, content_raw, page_dict) = oriented_page_content(doc, page_id, opts)?;

    let bg_content_bytes = if (target_w - orig_w).abs() > 0.1 || (target_h - orig_h).abs() > 0.1 {
        let sx = target_w / orig_w;
        let sy = target_h / orig_h;
        let prefix = format!("q {sx:.6} 0 0 {sy:.6} 0 0 cm\n").into_bytes();
        [prefix, content_raw, b"\nQ".to_vec()].concat()
    } else {
        content_raw
    };

    let mut bg_xobj_dict = Dictionary::new();
    bg_xobj_dict.set("Type", Object::Name(b"XObject".to_vec()));
    bg_xobj_dict.set("Subtype", Object::Name(b"Form".to_vec()));
    bg_xobj_dict.set("BBox", Object::Array(layout.card_box.clone()));
    if let Ok(resources) = page_dict.get(b"Resources") {
        bg_xobj_dict.set("Resources", resources.clone());
    }

    let mut transform: Vec<u8> = Vec::new();
    if opts.background_offset_x_mm != 0.0 || opts.background_offset_y_mm != 0.0 {
        let ox = opts.background_offset_x_mm * crate::geometry::MM;
        let oy = opts.background_offset_y_mm * crate::geometry::MM;
        transform.extend_from_slice(format!("1 0 0 1 {ox:.4} {oy:.4} cm\n").as_bytes());
    }
    if opts.background_spin_deg != 0.0 {
        if let Some(m) = crate::geometry::word_transform(opts.background_spin_deg, false, false, target_w / 2.0, target_h / 2.0) {
            transform.extend_from_slice(format!("{:.6} {:.6} {:.6} {:.6} {:.4} {:.4} cm\n", m[0], m[1], m[2], m[3], m[4], m[5]).as_bytes());
        }
    }
    let panned_bg = if transform.is_empty() {
        bg_content_bytes.clone()
    } else {
        [b"q\n".to_vec(), transform, bg_content_bytes.clone(), b"\nQ".to_vec()].concat()
    };

    let backdrop_prefix: Vec<u8> = match opts.background_backdrop_color {
        Some(TextColor::Rgb(r, g, b)) => format!("q {r:.4} {g:.4} {b:.4} rg 0 0 {target_w:.4} {target_h:.4} re f Q\n").into_bytes(),
        Some(TextColor::Cmyk(c, m, y, k)) => format!("q {c:.4} {m:.4} {y:.4} {k:.4} k 0 0 {target_w:.4} {target_h:.4} re f Q\n").into_bytes(),
        None => Vec::new(),
    };
    let bg_form_content = [backdrop_prefix, panned_bg].concat();
    let bg_form = Stream::new(bg_xobj_dict, bg_form_content);
    Ok(doc.add_object(bg_form))
}

// Sequential variant of `generate_pdf`: for a background PDF with more than
// one page, build one Form XObject per page (each scaled to the same shared
// footprint) and cycle every CSV row's card to the next page in page order —
// row 0 -> page 1, row 1 -> page 2, ... wrapping back to page 1 once the pages
// run out, continuing across sheets (never resetting at a sheet boundary) —
// instead of repeating one page in every cell. All cards share one grid and
// one set of sheets, unlike `generate_pdf_multi_background`, which gives each
// page its own dedicated sheets. Print-only, mirroring the scope
// `background_page_mode` exposes in the web UI: no contour/combine-overlay or
// minimal-mode cropping support (both require a single shared background to
// crop/overlay against, which a per-card cycling background doesn't have).
pub fn generate_pdf_sequential_background(csv_data: Option<&str>, background_bytes: &[u8], opts: &Options) -> Result<GenerateOutput, Box<dyn std::error::Error>> {
    if opts.combine {
        return Err("sequential background mode does not support the alignment overlay (--combineb)".into());
    }
    if opts.minimal {
        return Err("sequential background mode does not support minimal-mode cropping".into());
    }

    let mut doc = Document::load_mem(background_bytes)?;
    let pages = doc.get_pages();
    let page_count = pages.len() as u32;
    if page_count <= 1 {
        return generate_pdf(csv_data, background_bytes, None, opts);
    }

    // Reference page/size: the same page `cards_per_page` and the single-page
    // path use (`background_page_number`, default 1), honoring an explicit
    // `card_width_mm`/`card_height_mm` target if the user set one — every other
    // page is then forced to this exact footprint so all cards fit one grid.
    let ref_page_id = pages
        .get(&opts.background_page_number)
        .copied()
        .or_else(|| pages.values().next().copied())
        .ok_or("No pages in background PDF")?;
    let (ref_w, ref_h, _, _) = oriented_page_content(&doc, ref_page_id, opts)?;
    let (target_w, target_h) = match (opts.card_width_mm, opts.card_height_mm) {
        (Some(tw_mm), Some(th_mm)) if tw_mm > 0.0 && th_mm > 0.0 => (tw_mm * crate::geometry::MM, th_mm * crate::geometry::MM),
        _ => (ref_w, ref_h),
    };

    let layout = CardLayout::compute(target_w, target_h, opts);

    let mut bg_form_ids = Vec::with_capacity(page_count as usize);
    for page_num in 1..=page_count {
        let page_id = *pages.get(&page_num).ok_or("Missing background page")?;
        bg_form_ids.push(build_sequential_bg_form(&mut doc, page_id, opts, &layout, target_w, target_h)?);
    }

    // Get pages root
    let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
    let catalog = doc.get_object(catalog_id)?;
    let pages_id = catalog.as_dict()?.get(b"Pages").unwrap().as_reference()?;

    // Remove all of the source PDF's original pages — their content is now
    // reused as the per-card BG XObjects built above (mirrors `generate_pdf`).
    // Every page is gone, so the root's Kids is cleared outright rather than
    // filtered: a retain() keyed on leaf page ids leaves any intermediate
    // `/Type /Pages` node in place (a background with enough pages to have a
    // balanced tree has these), dangling once its own leaf children are
    // deleted below — surfacing as stray empty, zero-dimension pages.
    let original_page_ids: std::collections::HashSet<lopdf::ObjectId> = pages.values().copied().collect();
    {
        let pages_obj = doc.get_object(pages_id)?;
        let pages_dict_orig = pages_obj.as_dict()?;
        let mut pages_dict = pages_dict_orig.clone();
        pages_dict.set("Kids", Object::Array(vec![]));
        pages_dict.set("Count", Object::Integer(0));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
    }
    for id in &original_page_ids {
        doc.objects.remove(id);
    }

    let font_bytes_list: Vec<&[u8]> = if opts.font_data.is_empty() {
        vec![MONTSERRAT_BOLD_TTF]
    } else {
        opts.font_data.iter().map(|v| v.as_slice()).collect()
    };
    let embedded_fonts = embed_fonts(&mut doc, &font_bytes_list)?;

    let csv_data = csv_data.ok_or("csv data is required")?;
    let (card_ids, text_overflow) = cards::build_card_xobjects(&mut doc, csv_data, opts, &embedded_fonts, &layout, &bg_form_ids)?;
    finalize_font_subsets(&mut doc, &embedded_fonts, &card_ids)?;

    for chunk in card_ids.chunks(layout.cards_per_page) {
        let mut operations = Vec::new();
        let mut xobjects = Dictionary::new();

        for (i, card_id) in chunk.iter().enumerate() {
            let (x, y) = layout.position(i);
            let name = format!("C{}", i);
            operations.push(Operation::new("q", vec![]));
            operations.push(Operation::new("cm", vec![
                Object::Real(1.0), Object::Real(0.0),
                Object::Real(0.0), Object::Real(1.0),
                Object::Real(x), Object::Real(y),
            ]));
            operations.push(Operation::new("Do", vec![Object::Name(name.clone().into_bytes())]));
            operations.push(Operation::new("Q", vec![]));
            xobjects.set(name, Object::Reference(*card_id));
        }

        operations.extend(layout.registration_circles());

        let content = Content { operations };
        let content_data = content.encode()?;
        let content_stream = Stream::new(Dictionary::new(), content_data);
        let content_id = doc.add_object(content_stream);

        let mut page_dict = Dictionary::new();
        page_dict.set("Type", Object::Name(b"Page".to_vec()));
        page_dict.set("Parent", Object::Reference(pages_id));
        page_dict.set("MediaBox", Object::Array(layout.host_box.clone()));
        page_dict.set("Contents", Object::Reference(content_id));
        page_dict.set("Resources", Object::Dictionary({
            let mut res = Dictionary::new();
            res.set("XObject", Object::Dictionary(xobjects));
            res
        }));

        let page_id = doc.add_object(Object::Dictionary(page_dict));

        let pages_obj = doc.get_object(pages_id)?;
        let pages_dict_orig = pages_obj.as_dict()?;
        let mut kids = pages_dict_orig.get(b"Kids").unwrap().as_array()?.clone();
        kids.push(Object::Reference(page_id));
        let count = pages_dict_orig.get(b"Count").unwrap().as_i64().unwrap_or(0) + 1;
        let mut pages_dict = pages_dict_orig.clone();
        pages_dict.set("Kids", Object::Array(kids));
        pages_dict.set("Count", Object::Integer(count));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
    }

    if opts.unprintable {
        ocg::make_unprintable(&mut doc, catalog_id)?;
    }

    let mut pdf = Vec::new();
    doc.save_to(&mut pdf)?;

    Ok(GenerateOutput {
        pdf,
        cards_per_page: layout.cards_per_page,
        path_length_per_card_mm: None,
        path_length_total_mm: None,
        node_count_per_card: None,
        node_count_total: None,
        sharp_turn_count_per_card: None,
        sharp_turn_count_total: None,
        time_cutting_per_card_s: None,
        time_cutting_total_s: None,
        text_overflow_count: text_overflow.count,
        text_overflow_samples: text_overflow.samples,
        symbol_failure_count: text_overflow.symbol_failure_count,
        symbol_failure_samples: text_overflow.symbol_failures,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::align::TextAlign;
    use crate::blend::BlendMode;
    use crate::barcode::Symbology;
    use crate::code_kind::CodeKind;
    use crate::color::{parse_color, parse_color_or_none};

    static BACKGROUND_PDF: &[u8] = include_bytes!("../../15x15.pdf");

    // Build a minimal multi-page PDF where each page has the given MediaBox size
    // (in points) and an empty content stream. Used to verify page selection.
    fn multi_page_pdf(sizes: &[(f32, f32)]) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let mut kids = Vec::new();
        for &(w, h) in sizes {
            let content_id = doc.add_object(Stream::new(Dictionary::new(), Content { operations: vec![] }.encode().unwrap()));
            let mut page_dict = Dictionary::new();
            page_dict.set("Type", Object::Name(b"Page".to_vec()));
            page_dict.set("Parent", Object::Reference(pages_id));
            page_dict.set("Contents", Object::Reference(content_id));
            page_dict.set("MediaBox", Object::Array(vec![Object::Real(0.0), Object::Real(0.0), Object::Real(w), Object::Real(h)]));
            kids.push(Object::Reference(doc.add_object(Object::Dictionary(page_dict))));
        }
        let mut pages_dict = Dictionary::new();
        pages_dict.set("Type", Object::Name(b"Pages".to_vec()));
        pages_dict.set("Count", Object::Integer(sizes.len() as i64));
        pages_dict.set("Kids", Object::Array(kids));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
        let mut catalog_dict = Dictionary::new();
        catalog_dict.set("Type", Object::Name(b"Catalog".to_vec()));
        catalog_dict.set("Pages", Object::Reference(pages_id));
        let catalog_id = doc.add_object(Object::Dictionary(catalog_dict));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let mut buf = Vec::new();
        doc.save_to(&mut buf).unwrap();
        buf
    }

    // Like `multi_page_pdf`, but the tree is *nested*: the first half of the
    // pages sit under an intermediate `/Type /Pages` node instead of directly
    // under the root, mirroring how real multi-page PDF writers balance large
    // trees. Used to catch page-tree cleanup that only retain()s over the
    // root's direct Kids and so leaves such a node dangling.
    fn nested_multi_page_pdf(sizes: &[(f32, f32)]) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let interior_id = doc.new_object_id();
        let split = sizes.len() / 2;

        let mut interior_kids = Vec::new();
        let mut root_kids = Vec::new();
        for (i, &(w, h)) in sizes.iter().enumerate() {
            let parent_id = if i < split { interior_id } else { pages_id };
            let content_id = doc.add_object(Stream::new(Dictionary::new(), Content { operations: vec![] }.encode().unwrap()));
            let mut page_dict = Dictionary::new();
            page_dict.set("Type", Object::Name(b"Page".to_vec()));
            page_dict.set("Parent", Object::Reference(parent_id));
            page_dict.set("Contents", Object::Reference(content_id));
            page_dict.set("MediaBox", Object::Array(vec![Object::Real(0.0), Object::Real(0.0), Object::Real(w), Object::Real(h)]));
            let page_id = doc.add_object(Object::Dictionary(page_dict));
            if i < split {
                interior_kids.push(Object::Reference(page_id));
            } else {
                root_kids.push(Object::Reference(page_id));
            }
        }

        let mut interior_dict = Dictionary::new();
        interior_dict.set("Type", Object::Name(b"Pages".to_vec()));
        interior_dict.set("Parent", Object::Reference(pages_id));
        interior_dict.set("Count", Object::Integer(interior_kids.len() as i64));
        interior_dict.set("Kids", Object::Array(interior_kids));
        doc.objects.insert(interior_id, Object::Dictionary(interior_dict));

        let mut kids = vec![Object::Reference(interior_id)];
        kids.extend(root_kids);
        let mut pages_dict = Dictionary::new();
        pages_dict.set("Type", Object::Name(b"Pages".to_vec()));
        pages_dict.set("Count", Object::Integer(sizes.len() as i64));
        pages_dict.set("Kids", Object::Array(kids));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));

        let mut catalog_dict = Dictionary::new();
        catalog_dict.set("Type", Object::Name(b"Catalog".to_vec()));
        catalog_dict.set("Pages", Object::Reference(pages_id));
        let catalog_id = doc.add_object(Object::Dictionary(catalog_dict));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let mut buf = Vec::new();
        doc.save_to(&mut buf).unwrap();
        buf
    }

    // Number of `/Type /Pages` dictionaries *reachable from the catalog's page
    // tree root* — should be exactly 1 (the root itself) once a background's
    // original tree has been fully cleared out of the tree, regardless of
    // whether any of its objects still linger unreferenced elsewhere in the
    // file (harmless, like the background's unused fonts/images would be). A
    // dangling intermediate node still linked into Kids (left behind once its
    // own leaf children are deleted, but the node itself never unlinked)
    // counts as an extra page-tree node here even though lopdf's own
    // `get_pages()` is tolerant enough to silently skip its now-missing
    // children instead of surfacing them as extra pages.
    fn count_reachable_pages_nodes(doc: &Document) -> usize {
        fn walk(doc: &Document, id: lopdf::ObjectId, count: &mut usize) {
            let Ok(dict) = doc.get_object(id).and_then(|o| o.as_dict()) else { return };
            if dict.get(b"Type").ok().and_then(|t| t.as_name().ok()) != Some(b"Pages".as_slice()) {
                return;
            }
            *count += 1;
            if let Ok(kids) = dict.get(b"Kids").and_then(|k| k.as_array()) {
                for kid in kids {
                    if let Ok(r) = kid.as_reference() {
                        walk(doc, r, count);
                    }
                }
            }
        }
        let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let catalog = doc.get_object(catalog_id).unwrap();
        let root_id = catalog.as_dict().unwrap().get(b"Pages").unwrap().as_reference().unwrap();
        let mut count = 0;
        walk(doc, root_id, &mut count);
        count
    }

    // A single-page PDF with the given MediaBox (points) and `/Rotate` value.
    fn rotated_page_pdf(w: f32, h: f32, rotate: i64) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content_id = doc.add_object(Stream::new(Dictionary::new(), Content { operations: vec![] }.encode().unwrap()));
        let mut page_dict = Dictionary::new();
        page_dict.set("Type", Object::Name(b"Page".to_vec()));
        page_dict.set("Parent", Object::Reference(pages_id));
        page_dict.set("Contents", Object::Reference(content_id));
        page_dict.set("MediaBox", Object::Array(vec![Object::Real(0.0), Object::Real(0.0), Object::Real(w), Object::Real(h)]));
        page_dict.set("Rotate", Object::Integer(rotate));
        let page_id = doc.add_object(Object::Dictionary(page_dict));
        let mut pages_dict = Dictionary::new();
        pages_dict.set("Type", Object::Name(b"Pages".to_vec()));
        pages_dict.set("Count", Object::Integer(1));
        pages_dict.set("Kids", Object::Array(vec![Object::Reference(page_id)]));
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
        let mut catalog_dict = Dictionary::new();
        catalog_dict.set("Type", Object::Name(b"Catalog".to_vec()));
        catalog_dict.set("Pages", Object::Reference(pages_id));
        let catalog_id = doc.add_object(Object::Dictionary(catalog_dict));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let mut buf = Vec::new();
        doc.save_to(&mut buf).unwrap();
        buf
    }

    #[test]
    fn no_cut_background_honors_page_rotation() {
        // A landscape MediaBox (200x100) with /Rotate 90 is *displayed* portrait
        // (100x200). The generated no-cut card page must adopt the displayed size,
        // so the orientation matches the pdf.js preview instead of flipping.
        let bg = rotated_page_pdf(200.0, 100.0, 90);
        let out = generate_pdf(Some("1A 1\n"), &bg, None, &Options { no_cut: true, ..Options::default() })
            .expect("rotated no-cut generation should succeed");
        let doc = Document::load_mem(&out.pdf).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        let (w, h) = (num(&mb[2]), num(&mb[3]));
        assert!((w - 100.0).abs() < 0.5 && (h - 200.0).abs() < 0.5, "expected displayed 100x200, got {w}x{h}");

        // An unrotated landscape page stays landscape (no swap).
        let flat = rotated_page_pdf(200.0, 100.0, 0);
        let out2 = generate_pdf(Some("1A 1\n"), &flat, None, &Options { no_cut: true, ..Options::default() }).unwrap();
        let doc2 = Document::load_mem(&out2.pdf).unwrap();
        let pid2 = *doc2.get_pages().values().next().unwrap();
        let mb2 = doc2.get_object(pid2).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        assert!((num(&mb2[2]) - 200.0).abs() < 0.5 && (num(&mb2[3]) - 100.0).abs() < 0.5, "unrotated page should stay 200x100");
    }

    #[test]
    fn no_cut_background_honors_user_rotation() {
        // A user-applied 90° rotation on an unrotated landscape page (200x100)
        // must produce a portrait (100x200) card, same as an intrinsic /Rotate 90.
        let bg = rotated_page_pdf(200.0, 100.0, 0);
        let out = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_rotation: 90, no_cut: true, ..Options::default() })
            .expect("user-rotated no-cut generation should succeed");
        let doc = Document::load_mem(&out.pdf).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        assert!((num(&mb[2]) - 100.0).abs() < 0.5 && (num(&mb[3]) - 200.0).abs() < 0.5, "expected displayed 100x200, got {}x{}", num(&mb[2]), num(&mb[3]));

        // User rotation stacks with the page's own /Rotate: 90 (page) + 90 (user)
        // = 180, so the dimensions return to the stored 200x100.
        let bg90 = rotated_page_pdf(200.0, 100.0, 90);
        let out2 = generate_pdf(Some("1A 1\n"), &bg90, None, &Options { background_rotation: 90, no_cut: true, ..Options::default() }).unwrap();
        let doc2 = Document::load_mem(&out2.pdf).unwrap();
        let pid2 = *doc2.get_pages().values().next().unwrap();
        let mb2 = doc2.get_object(pid2).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        assert!((num(&mb2[2]) - 200.0).abs() < 0.5 && (num(&mb2[3]) - 100.0).abs() < 0.5, "90+90 should be 180 → 200x100");
    }

    #[test]
    fn background_flip_bakes_a_mirror_into_the_output() {
        // Flipping mirrors the background content, so each flip axis (and the
        // combination) yields a distinct output; the MediaBox is unchanged.
        let bg = rotated_page_pdf(200.0, 100.0, 0);
        let make = |fx: bool, fy: bool| {
            generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_flip_x: fx, background_flip_y: fy, no_cut: true, ..Options::default() }).unwrap().pdf
        };
        let plain = make(false, false);
        let flip_x = make(true, false);
        let flip_y = make(false, true);
        assert_ne!(plain, flip_x, "flip X should change the background content");
        assert_ne!(plain, flip_y, "flip Y should change the background content");
        assert_ne!(flip_x, flip_y, "X and Y flips must differ");

        // A mirror leaves the card dimensions untouched (200x100 stays 200x100).
        let doc = Document::load_mem(&flip_x).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        assert!((num(&mb[2]) - 200.0).abs() < 0.5 && (num(&mb[3]) - 100.0).abs() < 0.5);
    }

    #[test]
    fn background_offset_pans_the_drawn_background() {
        let bg = rotated_page_pdf(200.0, 100.0, 0);
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };

        let plain = generate_pdf(Some("1A 1\n"), &bg, None, &Options { no_cut: true, ..Options::default() }).unwrap().pdf;
        let panned = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_offset_x_mm: 5.0, background_offset_y_mm: -3.0, no_cut: true, ..Options::default() }).unwrap().pdf;
        assert_ne!(plain, panned, "a nonzero background offset must change the output");

        // The card rectangle is unchanged — only the content shifts inside it.
        let doc = Document::load_mem(&panned).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        assert!((num(&mb[2]) - 200.0).abs() < 0.5 && (num(&mb[3]) - 100.0).abs() < 0.5);

        // The drawn background Form carries the outer translate (5mm, -3mm in points).
        let ox = 5.0 * crate::geometry::MM;
        let oy = -3.0 * crate::geometry::MM;
        let needle = format!("1 0 0 1 {ox:.4} {oy:.4} cm");
        let found = doc.objects.values().any(|o| matches!(o, Object::Stream(s) if String::from_utf8_lossy(&s.content).contains(&needle)));
        assert!(found, "expected the background Form to contain the translate {needle:?}");
    }

    #[test]
    fn background_spin_rotates_the_drawn_background_about_the_card_center() {
        let bg = rotated_page_pdf(200.0, 100.0, 0);
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };

        let plain = generate_pdf(Some("1A 1\n"), &bg, None, &Options { no_cut: true, ..Options::default() }).unwrap().pdf;
        let spun = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_spin_deg: 20.0, no_cut: true, ..Options::default() }).unwrap().pdf;
        assert_ne!(plain, spun, "a nonzero spin must change the output");

        // The card rectangle is unchanged — only the content rotates inside it.
        let doc = Document::load_mem(&spun).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        assert!((num(&mb[2]) - 200.0).abs() < 0.5 && (num(&mb[3]) - 100.0).abs() < 0.5);

        // The drawn background carries the rotation `cm` about the card center (100, 50):
        // cos(20°) ≈ 0.9397. e = cx − (a·cx + c·cy); with a=cos, c=−sin(20°)≈−0.3420 →
        // e = 100 − (0.9397·100 + 0.3420·50) = 100 − 111.07 = -11.07 (approx).
        let (sin, cos) = 20f32.to_radians().sin_cos();
        let cx = 100.0f32; let cy = 50.0f32;
        let e = cx - (cos * cx + (-sin) * cy);
        let needle = format!("{cos:.6} {sin:.6} {:.6} {cos:.6} {e:.4}", -sin);
        let found = doc.objects.values().any(|o| matches!(o, Object::Stream(s) if String::from_utf8_lossy(&s.content).contains(&needle)));
        assert!(found, "expected the background Form to contain the spin matrix {needle:?}");
    }

    #[test]
    fn contour_spin_reorigins_the_cut_to_its_footprint() {
        // A 200x100 contour spun 30°: the cut page must grow to the spun footprint
        // (no clipping at the un-spun box) and the content must carry the box clip,
        // the spin about the box center, and the footprint re-origin.
        let bg = rotated_page_pdf(200.0, 100.0, 0);
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        let m = crate::geometry::word_transform(30.0, false, false, 100.0, 50.0).unwrap();
        let (bx0, by0, bx1, by1) = crate::geometry::rect_transform_bbox(&m, 200.0, 100.0);
        let mm = crate::geometry::MM;
        let out = generate_pdf(None, &bg, None, &Options {
            contour: true,
            no_cut: true,
            background_spin_deg: 30.0,
            contour_footprint_left_mm: Some(bx0 / mm),
            contour_footprint_bottom_mm: Some(by0 / mm),
            contour_footprint_width_mm: Some((bx1 - bx0) / mm),
            contour_footprint_height_mm: Some((by1 - by0) / mm),
            ..Options::default()
        }).expect("spun contour generation should succeed");

        // Page = footprint: 200·cos30 + 100·sin30 ≈ 223.2 wide, 200·sin30 + 100·cos30 ≈ 186.6 tall.
        let doc = Document::load_mem(&out.pdf).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
        assert!((num(&mb[2]) - (bx1 - bx0)).abs() < 0.5, "page width should be the spun footprint, got {}", num(&mb[2]));
        assert!((num(&mb[3]) - (by1 - by0)).abs() < 0.5, "page height should be the spun footprint, got {}", num(&mb[3]));

        // The contour Form carries: the re-origin translate, the spin matrix, and the
        // un-spun box kept as a precise clip path.
        let needle_translate = format!("1 0 0 1 {:.4} {:.4} cm", -bx0, -by0);
        let (sin, cos) = 30f32.to_radians().sin_cos();
        let e = 100.0 - (cos * 100.0 + (-sin) * 50.0);
        let needle_spin = format!("{cos:.6} {sin:.6} {:.6} {cos:.6} {e:.4}", -sin);
        let needle_clip = "0 0 200.0000 100.0000 re W n";
        let found = doc.objects.values().any(|o| matches!(o, Object::Stream(s) if {
            let c = String::from_utf8_lossy(&s.content);
            c.contains(&needle_translate) && c.contains(&needle_spin) && c.contains(needle_clip)
        }));
        assert!(found, "expected the cut Form to bake re-origin + spin + box clip");
    }

    #[test]
    fn background_backdrop_color_paints_a_fill_behind_the_background() {
        let bg = rotated_page_pdf(200.0, 100.0, 0);
        let plain = generate_pdf(Some("1A 1\n"), &bg, None, &Options { no_cut: true, ..Options::default() }).unwrap().pdf;
        let filled = generate_pdf(Some("1A 1\n"), &bg, None, &Options {
            background_backdrop_color: Some(crate::color::TextColor::Rgb(1.0, 0.0, 0.0)),
            no_cut: true,
            ..Options::default()
        }).unwrap().pdf;
        assert_ne!(plain, filled, "a backdrop color must change the output");

        // The background Form carries a red fill spanning the card (200x100), painted
        // before the background so vacated/transparent zones show it.
        let doc = Document::load_mem(&filled).unwrap();
        let found = doc.objects.values().any(|o| matches!(o, Object::Stream(s) if {
            let c = String::from_utf8_lossy(&s.content);
            c.contains("1.0000 0.0000 0.0000 rg") && c.contains("0 0 200.0000 100.0000 re f")
        }));
        assert!(found, "expected a full-card red fill in the background Form");
    }

    #[test]
    fn generate_print_pdf_uses_selected_background_page() {
        // A small page 1 fits many cards per host sheet; a large page 2 fits
        // fewer. Selecting page 2 must change the layout, proving the page
        // number reaches the generator rather than always using page 1.
        let bg = multi_page_pdf(&[(72.0, 72.0), (288.0, 360.0)]);

        let page1 = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_page_number: 1, ..Options::default() })
            .expect("page 1 generation should succeed");
        let page2 = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_page_number: 2, ..Options::default() })
            .expect("page 2 generation should succeed");

        assert!(page1.cards_per_page > page2.cards_per_page, "larger page 2 should fit fewer cards");
    }

    #[test]
    fn generate_print_pdf_falls_back_to_first_page_when_out_of_range() {
        let bg = multi_page_pdf(&[(72.0, 72.0), (288.0, 360.0)]);
        let out_of_range = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_page_number: 99, ..Options::default() })
            .expect("out-of-range page should fall back to page 1");
        let first = generate_pdf(Some("1A 1\n"), &bg, None, &Options { background_page_number: 1, ..Options::default() })
            .expect("page 1 generation should succeed");
        assert_eq!(out_of_range.cards_per_page, first.cards_per_page);
    }

    #[test]
    fn generate_no_cut_drops_unselected_background_pages() {
        // A multi-page background upload (e.g. print on one page, cut outline on
        // another). Selecting one page must not leave the others in the output:
        // a single code in no-cut mode yields exactly one card page, never the
        // stray source pages on top of it.
        let bg = multi_page_pdf(&[(288.0, 360.0), (288.0, 360.0)]);
        let out = generate_pdf(
            Some("1A 1\n"),
            &bg,
            None,
            &Options { background_page_number: 2, no_cut: true, ..Options::default() },
        )
        .expect("no-cut generation should succeed");
        let doc = Document::load_mem(&out.pdf).expect("output should be a valid PDF");
        assert_eq!(doc.get_pages().len(), 1, "only the generated card page should remain");
    }

    #[test]
    fn generate_no_cut_drops_unselected_background_pages_with_nested_tree() {
        // Same as above, but the source PDF's page tree is nested (an
        // intermediate `/Type /Pages` node holds some of the pages) rather than
        // flat — a retain() that only checks the root's direct Kids leaves that
        // node dangling once its own leaf pages are deleted, surfacing as stray
        // empty, zero-dimension pages in the output.
        let bg = nested_multi_page_pdf(&[(288.0, 360.0), (288.0, 360.0), (288.0, 360.0), (288.0, 360.0)]);
        let out = generate_pdf(
            Some("1A 1\n"),
            &bg,
            None,
            &Options { background_page_number: 3, no_cut: true, ..Options::default() },
        )
        .expect("no-cut generation should succeed");
        let doc = Document::load_mem(&out.pdf).expect("output should be a valid PDF");
        assert_eq!(doc.get_pages().len(), 1, "only the generated card page should remain, not a stray nested-tree remnant");
        assert_eq!(count_reachable_pages_nodes(&doc), 1, "the intermediate /Type /Pages node must not survive as a dangling remnant");
    }

    #[test]
    fn generate_multi_background_joins_pages_in_order() {
        // Three distinctly-sized background pages, no_cut so each run's single
        // card page is sized to its own background page. One CSV row means each
        // run produces exactly one page, so the joined output should have all
        // three, in page order (run 1's page, then run 2's, then run 3's).
        let sizes = [(72.0, 72.0), (144.0, 100.0), (200.0, 50.0)];
        let bg = multi_page_pdf(&sizes);
        let opts = Options { no_cut: true, ..Options::default() };
        let out = generate_pdf_multi_background(Some("1A 1\n"), &bg, None, &opts)
            .expect("multi-background generation should succeed");

        let doc = Document::load_mem(&out.pdf).expect("output should be a valid PDF");
        let pages = doc.get_pages();
        assert_eq!(pages.len(), sizes.len(), "one output page per background page");

        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        for (i, page_id) in pages.values().enumerate() {
            let mb = doc.get_object(*page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
            let (w, h) = (num(&mb[2]), num(&mb[3]));
            let (ew, eh) = sizes[i];
            assert!((w - ew).abs() < 0.5 && (h - eh).abs() < 0.5, "page {i} expected {ew}x{eh}, got {w}x{h}");
        }
    }

    #[test]
    fn generate_multi_background_single_page_matches_plain_generation() {
        // A 1-page background should short-circuit straight to `generate_pdf`,
        // producing byte-identical output.
        let bg = multi_page_pdf(&[(72.0, 72.0)]);
        let opts = Options { no_cut: true, ..Options::default() };
        let plain = generate_pdf(Some("1A 1\n"), &bg, None, &opts).unwrap();
        let multi = generate_pdf_multi_background(Some("1A 1\n"), &bg, None, &opts).unwrap();
        assert_eq!(multi.pdf, plain.pdf, "single-page background must match plain generate_pdf exactly");
        assert_eq!(multi.cards_per_page, plain.cards_per_page);
    }

    #[test]
    fn generate_multi_background_sums_overflow_counts_but_dedupes_samples() {
        // The same CSV runs unchanged against every background page, so the same
        // row overflows on every run: the count should reflect all N occurrences,
        // but the sample list should report the offending row only once.
        let (w, h) = {
            let doc = Document::load_mem(BACKGROUND_PDF).unwrap();
            let page_id = *doc.get_pages().values().next().unwrap();
            let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap();
            let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
            (num(&mb[2]), num(&mb[3]))
        };
        let bg = multi_page_pdf(&[(w, h), (w, h), (w, h)]);
        let opts = Options { font_sizes: vec![14.0], text_y_mm: vec![7.0], ..Options::default() };

        let single = generate_pdf(Some("LONGCODE123\n"), &bg, None, &opts).unwrap();
        assert!(single.text_overflow_count > 0, "long code should overflow a single run too");

        let out = generate_pdf_multi_background(Some("LONGCODE123\n"), &bg, None, &opts)
            .expect("multi-background generation should succeed");
        assert_eq!(out.text_overflow_count, 3 * single.text_overflow_count, "count sums across the 3 runs");
        assert_eq!(out.text_overflow_samples, vec!["LONGCODE123".to_string()], "sample deduped across runs");
    }

    // Which of `sizes` a generated card's `BG` Form XObject was built from, given
    // every page is forced to the same `(target_w, target_h)` footprint: a page
    // whose native size already matches the target is embedded unscaled (no `cm`
    // op), everything else carries a `q sx 0 0 sy 0 0 cm` prefix this reads back.
    fn card_source_page(doc: &Document, card_id: lopdf::ObjectId, target_w: f32, target_h: f32, sizes: &[(f32, f32)]) -> usize {
        let card = &doc.get_object(card_id).unwrap().as_stream().unwrap().dict;
        let res = card.get(b"Resources").unwrap().as_dict().unwrap();
        let xobjs = res.get(b"XObject").unwrap().as_dict().unwrap();
        let bg_ref = xobjs.get(b"BG").unwrap().as_reference().unwrap();
        let bg_stream = doc.get_object(bg_ref).unwrap().as_stream().unwrap();
        let content_bytes = bg_stream.decompressed_content().unwrap_or_else(|_| bg_stream.content.clone());
        let content = Content::decode(&content_bytes).unwrap();
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        for op in &content.operations {
            if op.operator == "cm" && op.operands.len() == 6 {
                let (sx, sy) = (num(&op.operands[0]), num(&op.operands[3]));
                let (orig_w, orig_h) = (target_w / sx, target_h / sy);
                return sizes.iter().position(|&(w, h)| (w - orig_w).abs() < 0.5 && (h - orig_h).abs() < 0.5)
                    .unwrap_or_else(|| panic!("no size in {sizes:?} matches back-computed {orig_w}x{orig_h}"));
            }
        }
        // No scale op: the page's own native size already matched the target.
        sizes.iter().position(|&(w, h)| (w - target_w).abs() < 0.5 && (h - target_h).abs() < 0.5)
            .unwrap_or_else(|| panic!("no size in {sizes:?} matches unscaled target {target_w}x{target_h}"))
    }

    // Card object IDs in "C0", "C1", ... order from the (single, in these tests)
    // output page's Resources.
    fn ordered_card_ids(doc: &Document) -> Vec<lopdf::ObjectId> {
        let page_id = *doc.get_pages().values().next().unwrap();
        let page = doc.get_object(page_id).unwrap().as_dict().unwrap();
        let xobjs = page.get(b"Resources").unwrap().as_dict().unwrap().get(b"XObject").unwrap().as_dict().unwrap();
        let mut names: Vec<&Vec<u8>> = xobjs.iter().map(|(k, _)| k).collect();
        names.sort_by_key(|n| String::from_utf8_lossy(n)[1..].parse::<usize>().unwrap_or(0));
        names.into_iter().map(|n| xobjs.get(n).unwrap().as_reference().unwrap()).collect()
    }

    #[test]
    fn sequential_mode_cycles_backgrounds_per_row() {
        // Three distinctly-sized pages, 4 CSV rows: row 0 -> page 1 (the
        // reference/target size, unscaled), row 1 -> page 2, row 2 -> page 3,
        // row 3 wraps back to page 1 — continuing past the page count rather
        // than resetting or erroring.
        let sizes = [(72.0, 72.0), (144.0, 100.0), (200.0, 50.0)];
        let bg = multi_page_pdf(&sizes);
        let out = generate_pdf_sequential_background(Some("A\nB\nC\nD\n"), &bg, &Options::default())
            .expect("sequential generation should succeed");

        let doc = Document::load_mem(&out.pdf).unwrap();
        assert_eq!(doc.get_pages().len(), 1, "4 cards fit on a single sheet at these sizes");
        let card_ids = ordered_card_ids(&doc);
        assert_eq!(card_ids.len(), 4);

        let (target_w, target_h) = sizes[0];
        let got: Vec<usize> = card_ids.iter().map(|&id| card_source_page(&doc, id, target_w, target_h, &sizes)).collect();
        assert_eq!(got, vec![0, 1, 2, 0], "background page cycles 1,2,3,1 across the 4 rows");
    }

    #[test]
    fn sequential_mode_start_offset_continues_the_cycle() {
        // `background_page_start_offset` simulates a later web-worker batch of the
        // same job: with 2 rows already emitted by prior batches, this batch's own
        // row 0/1 must land on the pages a single unbatched call's row 2/3 would
        // have used (2, 0), not restart the cycle at page 1.
        let sizes = [(72.0, 72.0), (144.0, 100.0), (200.0, 50.0)];
        let bg = multi_page_pdf(&sizes);
        let opts = Options { background_page_start_offset: 2, ..Options::default() };
        let out = generate_pdf_sequential_background(Some("X\nY\n"), &bg, &opts)
            .expect("sequential generation with a start offset should succeed");

        let doc = Document::load_mem(&out.pdf).unwrap();
        let card_ids = ordered_card_ids(&doc);
        let (target_w, target_h) = sizes[0];
        let got: Vec<usize> = card_ids.iter().map(|&id| card_source_page(&doc, id, target_w, target_h, &sizes)).collect();
        assert_eq!(got, vec![2, 0], "offset 2 continues the cycle at page 3, then wraps to page 1");
    }

    #[test]
    fn sequential_mode_falls_back_to_generate_pdf_for_single_page_background() {
        // A 1-page background should short-circuit straight to `generate_pdf`,
        // producing byte-identical output.
        let bg = multi_page_pdf(&[(72.0, 72.0)]);
        let opts = Options { no_cut: true, ..Options::default() };
        let plain = generate_pdf(Some("1A 1\n"), &bg, None, &opts).unwrap();
        let sequential = generate_pdf_sequential_background(Some("1A 1\n"), &bg, &opts).unwrap();
        assert_eq!(sequential.pdf, plain.pdf, "single-page background must match plain generate_pdf exactly");
        assert_eq!(sequential.cards_per_page, plain.cards_per_page);
    }

    #[test]
    fn sequential_mode_drops_unselected_background_pages_with_nested_tree() {
        // Same bug as `generate_no_cut_drops_unselected_background_pages_with_nested_tree`,
        // but for the sequential path's own page-tree cleanup: a background PDF
        // whose tree is nested must not leave a dangling intermediate `/Type
        // /Pages` node behind as a stray empty, zero-dimension output page.
        let bg = nested_multi_page_pdf(&[(72.0, 72.0), (72.0, 72.0), (72.0, 72.0), (72.0, 72.0)]);
        let out = generate_pdf_sequential_background(Some("A\nB\n"), &bg, &Options::default())
            .expect("sequential generation should succeed");
        let doc = Document::load_mem(&out.pdf).expect("output should be a valid PDF");
        assert_eq!(doc.get_pages().len(), 1, "only the tiled host sheet should remain, not a stray nested-tree remnant");
        assert_eq!(count_reachable_pages_nodes(&doc), 1, "the intermediate /Type /Pages node must not survive as a dangling remnant");
    }

    #[test]
    fn generate_contour_pdf() {
        let opts = Options { contour: true, ..Options::default() };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("contour generation should succeed");

        assert!(out.pdf.starts_with(b"%PDF"));
        assert!(out.cards_per_page >= 1);
    }

    #[test]
    fn contour_appends_partial_page_for_last_sheet() {
        // Count the `Do /BG` operations (one per drawn cell) on a page.
        fn bg_cells(doc: &Document, page_id: lopdf::ObjectId) -> usize {
            let parsed = Content::decode(&doc.get_page_content(page_id).unwrap()).unwrap();
            parsed.operations.iter().filter(|op| {
                op.operator == "Do" && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"BG")
            }).count()
        }

        let base = Options { contour: true, ..Options::default() };
        let cpp = generate_pdf(None, BACKGROUND_PDF, None, &base)
            .expect("contour generation should succeed").cards_per_page;
        assert!(cpp > 3, "test needs a grid with more than 3 cells per page (got {cpp})");

        // A job that spills onto a partial last sheet (a full sheet + 3 cards) →
        // full page (cpp cells) + an extra partial page cutting only the 3 real cards.
        let spill = Options { contour_total_cards: Some(cpp + 3), ..base.clone() };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &spill).unwrap();
        let doc = Document::load_mem(&out.pdf).unwrap();
        let pages: Vec<_> = doc.get_pages().into_values().collect();
        assert_eq!(pages.len(), 2, "spill job should yield a full page plus a partial page");
        assert_eq!(bg_cells(&doc, pages[0]), cpp, "first page is the full grid");
        assert_eq!(bg_cells(&doc, pages[1]), 3, "second page cuts only the last sheet's 3 cards");

        // An exact multiple of a full sheet → single full page, no extra.
        let exact = Options { contour_total_cards: Some(cpp * 2), ..base.clone() };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &exact).unwrap();
        let doc = Document::load_mem(&out.pdf).unwrap();
        assert_eq!(doc.get_pages().len(), 1, "a full last sheet needs no extra page");

        // The whole job is a single partial sheet (< one page) → only the partial page,
        // no wasted full grid.
        let sub = Options { contour_total_cards: Some(3), ..base };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &sub).unwrap();
        let doc = Document::load_mem(&out.pdf).unwrap();
        let pages: Vec<_> = doc.get_pages().into_values().collect();
        assert_eq!(pages.len(), 1, "a sub-page job is a single partial page");
        assert_eq!(bg_cells(&doc, pages[0]), 3, "and it cuts only the 3 existing cards");
    }

    #[test]
    fn no_cut_contour_canvas_sizes_page_to_background() {
        use crate::geometry::MM;
        // A small (72pt = 1in square) contour. With a canvas + offset the no-cut
        // cut page is sized to the canvas (so a smaller, offset contour cuts in
        // the right place); without a canvas it keeps the contour's own size.
        let contour = multi_page_pdf(&[(72.0, 72.0)]);
        let page_media_box = |pdf: &[u8]| -> (f32, f32) {
            let doc = Document::load_mem(pdf).unwrap();
            let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
            let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap().clone();
            let n = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => panic!() };
            (n(&mb[2]), n(&mb[3]))
        };

        let opts = Options {
            contour: true,
            no_cut: true,
            contour_canvas_width_mm: Some(60.0),
            contour_canvas_height_mm: Some(40.0),
            contour_offset_x_mm: 5.0,
            contour_offset_y_mm: 3.0,
            ..Options::default()
        };
        let out = generate_pdf(None, &contour, None, &opts).expect("contour gen should succeed");
        let (w, h) = page_media_box(&out.pdf);
        assert!((w - 60.0 * MM).abs() < 0.5, "cut page width should equal the canvas");
        assert!((h - 40.0 * MM).abs() < 0.5, "cut page height should equal the canvas");

        // Legacy (no canvas) keeps the contour's own page size.
        let legacy = Options { contour: true, no_cut: true, ..Options::default() };
        let out2 = generate_pdf(None, &contour, None, &legacy).expect("contour gen should succeed");
        let (w2, _) = page_media_box(&out2.pdf);
        assert!((w2 - 72.0).abs() < 0.5, "without a canvas the page keeps the contour size");
    }

    // Extract each cell's placement `(x + offset_x, y + offset_y)` from the `cm`
    // operator immediately preceding its `Do /BG`, in draw order.
    fn contour_bg_placements(pdf: &[u8]) -> Vec<(f32, f32)> {
        let doc = Document::load_mem(pdf).unwrap();
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        let content = doc.get_page_content(page_id).unwrap();
        let parsed = Content::decode(&content).unwrap();
        let num = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        let mut placements = Vec::new();
        let mut last_cm: Option<(f32, f32)> = None;
        for op in &parsed.operations {
            if op.operator == "cm" && op.operands.len() == 6 {
                last_cm = Some((num(&op.operands[4]), num(&op.operands[5])));
            } else if op.operator == "Do" && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"BG") {
                placements.push(last_cm.expect("Do /BG should follow a cm"));
            }
        }
        placements
    }

    #[test]
    fn contour_canvas_keeps_grid_pitch_at_nominal_size_and_centers_shape() {
        use crate::geometry::MM;
        // A 20mm-square "shrunk" contour Form (stand-in for a redrawn -3mm circle,
        // tight to its own offset outline) with a 40mm nominal canvas and zero
        // gutter — mirrors the reported repro (Circle preset, redraw -3mm, gutter 0).
        let native_mm = 20.0;
        let canvas_mm = 40.0;
        let contour = multi_page_pdf(&[(native_mm * MM, native_mm * MM)]);
        let opts = Options {
            contour: true,
            contour_canvas_width_mm: Some(canvas_mm),
            contour_canvas_height_mm: Some(canvas_mm),
            offset_x_mm: 0.0,
            offset_y_mm: 0.0,
            ..Options::default()
        };
        let out = generate_pdf(None, &contour, None, &opts).expect("contour generation should succeed");
        let placements = contour_bg_placements(&out.pdf);
        assert!(placements.len() >= 2, "test needs at least 2 cells per row, got {}", placements.len());

        // Pitch between adjacent cells follows the 40mm canvas, not the 20mm native Form.
        let pitch = (placements[1].0 - placements[0].0).abs();
        assert!((pitch - canvas_mm * MM).abs() < 0.5, "cell pitch should follow the canvas size ({} pt), got {}", canvas_mm * MM, pitch);

        // The 20mm Form is centered within its 40mm cell: the drawn placement is
        // the cell's own (unoffset) origin plus a (canvas - native)/2 delta.
        let canvas_layout = CardLayout::compute(canvas_mm * MM, canvas_mm * MM, &opts);
        let (cell_x, cell_y) = canvas_layout.position_serpentine(0);
        let expected_delta = (canvas_mm - native_mm) / 2.0 * MM;
        assert!((placements[0].0 - cell_x - expected_delta).abs() < 0.5, "shape should be centered in X");
        assert!((placements[0].1 - cell_y - expected_delta).abs() < 0.5, "shape should be centered in Y");
    }

    #[test]
    fn no_cut_contour_canvas_centering_stays_disabled() {
        use crate::geometry::MM;
        // No-cut keeps its existing explicit-offset placement (no auto-centering
        // mixed in), even though the canvas-override match arm is no longer
        // gated on `no_cut` at the type level — a regression guard for the
        // `contour_canvas_keeps_grid_pitch_...` change above.
        let contour = multi_page_pdf(&[(72.0, 72.0)]);
        let opts = Options {
            contour: true,
            no_cut: true,
            contour_canvas_width_mm: Some(60.0),
            contour_canvas_height_mm: Some(40.0),
            contour_offset_x_mm: 5.0,
            contour_offset_y_mm: 3.0,
            ..Options::default()
        };
        let out = generate_pdf(None, &contour, None, &opts).expect("contour gen should succeed");
        let placements = contour_bg_placements(&out.pdf);
        assert_eq!(placements.len(), 1, "no-cut draws a single card");
        assert!((placements[0].0 - 5.0 * MM).abs() < 0.5, "no-cut placement must stay the explicit offset, not centered");
        assert!((placements[0].1 - 3.0 * MM).abs() < 0.5, "no-cut placement must stay the explicit offset, not centered");
    }

    #[test]
    fn generate_print_pdf() {
        let opts = Options::default();
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts).expect("print generation should succeed");

        assert!(out.pdf.starts_with(b"%PDF"));
        assert!(out.cards_per_page >= 1);
    }

    #[test]
    fn overflow_correction_shrinks_codes_to_fit() {
        // A long code at 14pt overflows the 15x15mm card width.
        let base = Options { font_sizes: vec![14.0], text_y_mm: vec![7.0], ..Options::default() };
        let uncorrected = generate_pdf(Some("LONGCODE123\n"), BACKGROUND_PDF, None, &base)
            .expect("print generation should succeed");
        assert!(uncorrected.text_overflow_count > 0, "long code should overflow at 14pt");

        // With correction and a low minimum, it shrinks until it fits -> no warning.
        let corrected = Options { correct_overflow: true, min_font_size_pt: 3.0, ..base.clone() };
        let out = generate_pdf(Some("LONGCODE123\n"), BACKGROUND_PDF, None, &corrected)
            .expect("print generation should succeed");
        assert_eq!(out.text_overflow_count, 0, "correction should make the code fit");

        // A minimum too high to fit leaves it flagged (still can't shrink enough).
        let floored = Options { correct_overflow: true, min_font_size_pt: 14.0, ..base };
        let out = generate_pdf(Some("LONGCODE123\n"), BACKGROUND_PDF, None, &floored)
            .expect("print generation should succeed");
        assert!(out.text_overflow_count > 0, "can't shrink below the minimum -> still flagged");
    }

    #[test]
    fn overflow_report_lists_the_whole_row_not_the_field() {
        // A 1pt keep region: every field on the row overflows. The report should
        // list the entire row once (fields joined by the separator), not each field.
        let tiny = vec![vec![(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]];
        let opts = Options {
            font_sizes: vec![9.0, 9.0],
            text_y_mm: vec![10.0, 4.0],
            contour_keep_polygons: tiny,
            ..Options::default()
        };
        let out = generate_pdf(Some("AB CD\n"), BACKGROUND_PDF, None, &opts).unwrap();
        assert_eq!(out.text_overflow_count, 1, "one overflowing row, not two fields");
        assert_eq!(out.text_overflow_samples, vec!["AB CD".to_string()], "reports the whole row");
    }

    #[test]
    fn contour_inset_flags_codes_that_hug_the_cut() {
        use crate::geometry::MM;
        // A keep region covering the whole 15x15mm card and a short code that fits
        // comfortably at the center.
        let card = 15.0 * MM;
        let keep = vec![vec![(0.0, 0.0), (card, 0.0), (card, card), (0.0, card)]];
        let base = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![7.0],
            contour_keep_polygons: keep,
            ..Options::default()
        };
        // Fits against the true cut.
        let out = generate_pdf(Some("AB\n"), BACKGROUND_PDF, None, &base).unwrap();
        assert_eq!(out.text_overflow_count, 0, "code fits the true cut");

        // A large inset erodes the cut so far that the code no longer clears it.
        let inset = Options { contour_inset_mm: 6.0, ..base.clone() };
        let out = generate_pdf(Some("AB\n"), BACKGROUND_PDF, None, &inset).unwrap();
        assert!(out.text_overflow_count > 0, "code too close to the cut with a 6mm inset");

        // With correction the code shrinks until it regains the clearance.
        let corrected = Options { correct_overflow: true, min_font_size_pt: 2.0, ..inset };
        let out = generate_pdf(Some("AB\n"), BACKGROUND_PDF, None, &corrected).unwrap();
        assert_eq!(out.text_overflow_count, 0, "correction restores the inset clearance");
    }

    #[test]
    fn contour_keep_region_governs_overflow_warning() {
        // A keep region that covers the whole 15x15mm card (and then some) leaves
        // every code safely inside -> no overflow flagged.
        let big = vec![vec![(-100.0, -100.0), (200.0, -100.0), (200.0, 200.0), (-100.0, 200.0)]];
        let opts = Options { contour_keep_polygons: big, ..Options::default() };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("print generation should succeed");
        assert_eq!(out.text_overflow_count, 0, "codes inside the cut must not be flagged");

        // A tiny 1pt keep region in the corner can't contain the glyphs -> flagged,
        // even though the codes sit comfortably within the page.
        let tiny = vec![vec![(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]];
        let opts = Options { contour_keep_polygons: tiny, ..Options::default() };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("print generation should succeed");
        assert!(out.text_overflow_count > 0, "codes the cut would slice must be flagged");
        assert!(!out.text_overflow_samples.is_empty(), "offending codes should be sampled");
    }

    #[test]
    fn contour_pdf_marks_registration_circles_nonprintable() {
        // The cut PDF's registration circles are positioning/print marks, not cut
        // lines, so they live in an Optional Content Group flagged non-printable.
        let opts = Options { contour: true, ..Options::default() };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("contour generation should succeed");
        let doc = Document::load_mem(&out.pdf).unwrap();

        // Catalog OCProperties → first OCG → Usage/Print/PrintState == OFF.
        let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let ocp = doc.get_object(catalog_id).unwrap().as_dict().unwrap()
            .get(b"OCProperties").expect("contour PDF should declare OCProperties").as_dict().unwrap();
        let ocg_ref = ocp.get(b"OCGs").unwrap().as_array().unwrap()[0].as_reference().unwrap();
        let ocg = doc.get_object(ocg_ref).unwrap().as_dict().unwrap();
        let print_state = ocg.get(b"Usage").unwrap().as_dict().unwrap()
            .get(b"Print").unwrap().as_dict().unwrap()
            .get(b"PrintState").unwrap().as_name().unwrap();
        assert_eq!(print_state, b"OFF", "registration circles must be non-printable");

        // The page wires that OCG into its Resources /Properties (so /OC … BDC resolves).
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        let props = doc.get_object(page_id).unwrap().as_dict().unwrap()
            .get(b"Resources").unwrap().as_dict().unwrap()
            .get(b"Properties").expect("contour page should map the OCG").as_dict().unwrap();
        assert_eq!(props.get(b"OC0").unwrap().as_reference().unwrap(), ocg_ref);
    }

    #[test]
    fn contour_pdf_omits_registration_circles_when_requested() {
        // "Nu desena cercurile": the cut PDF drops the three circles (and the OCG that
        // made them non-printable), but the imposition is untouched — the cut positions
        // must stay exactly where they are without the option, so print and cut align.
        let base = Options { contour: true, ..Options::default() };
        let with_circles = generate_pdf(None, BACKGROUND_PDF, None, &base).expect("contour generation should succeed");
        let out = generate_pdf(None, BACKGROUND_PDF, None, &Options { no_circles: true, ..base })
            .expect("contour generation should succeed");
        let doc = Document::load_mem(&out.pdf).unwrap();

        // No circles drawn → no Optional Content Group at all, and no page /Properties
        // mapping one (nothing references /OC0 any more).
        let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        assert!(
            doc.get_object(catalog_id).unwrap().as_dict().unwrap().get(b"OCProperties").is_err(),
            "no circles means no OCG to declare",
        );
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        assert!(
            doc.get_object(page_id).unwrap().as_dict().unwrap()
                .get(b"Resources").unwrap().as_dict().unwrap()
                .get(b"Properties").is_err(),
            "no circles means no /OC0 to resolve",
        );

        // The circles are the page's only marked content and its only fills, so both
        // operators disappear entirely.
        let parsed = Content::decode(&doc.get_page_content(page_id).unwrap()).unwrap();
        assert!(
            !parsed.operations.iter().any(|op| op.operator == "BDC" || op.operator == "f"),
            "the registration circles must not be drawn",
        );

        // Same imposition: same cards per page, and every cell placed identically.
        assert_eq!(out.cards_per_page, with_circles.cards_per_page);
        let placements = |pdf: &[u8]| {
            let d = Document::load_mem(pdf).unwrap();
            let (_, pid) = d.get_pages().into_iter().next().unwrap();
            Content::decode(&d.get_page_content(pid).unwrap()).unwrap().operations
                .iter()
                .filter(|op| op.operator == "cm")
                .map(|op| format!("{:?}", op.operands))
                .collect::<Vec<_>>()
        };
        assert_eq!(placements(&out.pdf), placements(&with_circles.pdf), "cut positions must not move");
    }

    #[test]
    fn grid_contour_doubles_lines_with_gutter() {
        use crate::geometry::MM;
        // A rectangle contour with a gutter (Decalaj) must draw two cut lines a
        // gutter apart at each interior boundary, not one shared line.
        let opts = Options {
            contour: true,
            contour_as_grid: true,
            offset_x_mm: 5.0,          // 5 mm gutter between columns
            host_width_mm: 100.0,
            host_height_mm: 100.0,
            circle_diameter_mm: 0.0,   // no registration circles → simpler content
            ..Options::default()
        };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("grid contour generation should succeed");
        let doc = Document::load_mem(&out.pdf).unwrap();
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        let parsed = Content::decode(&doc.get_page_content(page_id).unwrap()).unwrap();
        let n = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };

        // Collect the x of each vertical stroke (its `m` and `l` share the same x).
        let mut last_m: Option<(f32, f32)> = None;
        let mut vxs: Vec<f32> = Vec::new();
        for op in &parsed.operations {
            match op.operator.as_str() {
                "m" => last_m = Some((n(&op.operands[0]), n(&op.operands[1]))),
                "l" => {
                    if let Some((mx, _)) = last_m {
                        if (n(&op.operands[0]) - mx).abs() < 1e-3 {
                            vxs.push(mx);
                        }
                    }
                }
                _ => {}
            }
        }
        vxs.sort_by(|a, b| a.partial_cmp(b).unwrap());
        vxs.dedup_by(|a, b| (*a - *b).abs() < 1e-3);

        // At least two columns of cards, each contributing a left and a right edge.
        assert!(vxs.len() >= 4, "expected doubled vertical lines, got {vxs:?}");
        // Some interior boundary holds two lines exactly a gutter (5 mm) apart.
        let gutter = 5.0 * MM;
        let has_gutter_pair = vxs.windows(2).any(|w| (w[1] - w[0] - gutter).abs() < 0.5);
        assert!(has_gutter_pair, "expected two lines a gutter apart, xs (pt) = {vxs:?}");
    }

    // Every stroked line of a page as (from, to) in mm, in drawing order.
    // Grid pages stroke each line on its own (`m … l … S`).
    fn stroked_lines_mm(doc: &Document, page_id: lopdf::ObjectId) -> Vec<((f32, f32), (f32, f32))> {
        let mm = crate::geometry::MM;
        let parsed = Content::decode(&doc.get_page_content(page_id).unwrap()).unwrap();
        let n = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        let mut lines = Vec::new();
        let mut from: Option<(f32, f32)> = None;
        for op in &parsed.operations {
            match op.operator.as_str() {
                "m" => from = Some((n(&op.operands[0]) / mm, n(&op.operands[1]) / mm)),
                "l" => {
                    if let Some(f) = from {
                        lines.push((f, (n(&op.operands[0]) / mm, n(&op.operands[1]) / mm)));
                    }
                }
                _ => {}
            }
        }
        lines
    }

    #[test]
    fn partial_grid_sheet_shares_lines_and_stops_at_the_last_card() {
        // The partially-filled last sheet is a grid page too: neighbouring cards share
        // one cut line instead of each getting its own rectangle, and every line runs
        // only as far as the cards that need it — plus the same 1.5 mm overshoot past the
        // outermost card that the full page draws.
        //
        // 15×15 mm cards on a 100×100 mm sheet → a 6×6 grid (36 per sheet). 44 cards
        // leave a last sheet of 8: a full row of 6 plus 2 in the row above.
        let opts = Options {
            contour: true,
            contour_as_grid: true,
            measure_paths: true,
            host_width_mm: 100.0,
            host_height_mm: 100.0,
            offset_x_mm: 0.0,
            offset_y_mm: 0.0,
            circle_diameter_mm: 0.0,
            contour_total_cards: Some(44),
            ..Options::default()
        };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("grid contour generation should succeed");
        assert_eq!(out.cards_per_page, 36);
        let doc = Document::load_mem(&out.pdf).unwrap();
        let pages: Vec<_> = doc.get_pages().into_values().collect();
        assert_eq!(pages.len(), 2, "a full grid sheet plus the partial one");

        // Not stamped per-card outlines: the partial page draws lines, no card XObject.
        let parsed = Content::decode(&doc.get_page_content(pages[1]).unwrap()).unwrap();
        assert!(
            !parsed.operations.iter().any(|op| op.operator == "Do"),
            "the partial sheet must be drawn as grid lines, not tiled card outlines",
        );

        let lines = stroked_lines_mm(&doc, pages[1]);
        let mut verticals: Vec<(f32, f32, f32)> = Vec::new();   // (x, y_lo, y_hi)
        let mut horizontals: Vec<(f32, f32, f32)> = Vec::new(); // (y, x_lo, x_hi)
        for (a, b) in &lines {
            if (a.0 - b.0).abs() < 1e-3 {
                verticals.push((a.0, a.1.min(b.1), a.1.max(b.1)));
            } else {
                assert!((a.1 - b.1).abs() < 1e-3, "cut lines are axis-aligned");
                horizontals.push((a.1, a.0.min(b.0), a.0.max(b.0)));
            }
        }
        verticals.sort_by(|a, b| a.0.total_cmp(&b.0));
        horizontals.sort_by(|a, b| a.0.total_cmp(&b.0));

        // Shared edges are stroked once: 7 verticals (6 columns) and 3 horizontals
        // (the 2 occupied rows), not 8 separate card rectangles.
        assert_eq!(verticals.len(), 7, "one line per column edge, shared: {verticals:?}");
        assert_eq!(horizontals.len(), 3, "one line per row edge, shared: {horizontals:?}");

        let x0 = verticals[0].0;
        let y0 = verticals[0].1 + 1.5; // the bottom line starts 1.5 mm below the cards
        let len = |lo: f32, hi: f32| hi - lo;
        // The 2 cards of the short row sit at columns 0–1, so only the first three
        // verticals reach up into it (2 rows = 30 mm + 1.5 mm overshoot at each end);
        // the other four stop after the full row below (15 mm + the two overshoots).
        for (i, &(_, lo, hi)) in verticals.iter().enumerate() {
            let expected = if i < 3 { 33.0 } else { 18.0 };
            assert!((len(lo, hi) - expected).abs() < 0.05, "vertical {i} spans {} mm, expected {expected}", len(lo, hi));
            assert!((lo - (y0 - 1.5)).abs() < 0.05, "every vertical starts 1.5 mm below the bottom row");
        }
        // The two lower horizontals run the full 6-card row (90 mm + 1.5 mm each side);
        // the top edge of the short row spans just its 2 cards.
        for (j, &(_, lo, hi)) in horizontals.iter().enumerate() {
            let expected = if j < 2 { 93.0 } else { 33.0 };
            assert!((len(lo, hi) - expected).abs() < 0.05, "horizontal {j} spans {} mm, expected {expected}", len(lo, hi));
            assert!((lo - (x0 - 1.5)).abs() < 0.05, "every horizontal starts 1.5 mm left of the first column");
        }

        // The reported cutting metrics measure that same geometry: the full sheet's
        // 14 × 93 mm plus the partial sheet's 3·33 + 4·18 + 2·93 + 33 = 390 mm.
        let total_len = out.path_length_total_mm.expect("grid metrics should include path length");
        assert!((total_len - (14.0 * 93.0 + 390.0)).abs() < 0.5, "expected 1692 mm, got {total_len}");
        assert_eq!(out.node_count_total, Some(28 + 20), "two nodes per line on both sheets");
        assert_eq!(out.sharp_turn_count_total, Some(0), "straight grid lines have no sharp turns");
    }

    #[test]
    fn grid_contour_outermost_lines_cross_even_with_no_slack() {
        // 15 mm cards, 100 mm sheet, 5 mm registration circles: the 90 mm of usable
        // height holds exactly 6 rows, so the grid touches the circle zone on every
        // side. The outermost verticals must still run 1.5 mm past the lowest and
        // highest horizontal, and the outermost horizontals past the outermost
        // verticals, or the blade leaves an uncut corner.
        let opts = Options {
            contour: true,
            contour_as_grid: true,
            host_width_mm: 100.0,
            host_height_mm: 100.0,
            offset_x_mm: 0.0,
            offset_y_mm: 0.0,
            circle_diameter_mm: 5.0,
            ..Options::default()
        };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("grid contour generation should succeed");
        assert_eq!(out.cards_per_page, 36);
        let doc = Document::load_mem(&out.pdf).unwrap();
        let page = *doc.get_pages().values().next().unwrap();

        let (mut verticals, mut horizontals) = (Vec::new(), Vec::new());
        for (a, b) in stroked_lines_mm(&doc, page) {
            if (a.0 - b.0).abs() < 1e-3 {
                verticals.push((a.0, a.1.min(b.1), a.1.max(b.1)));
            } else {
                horizontals.push((a.1, a.0.min(b.0), a.0.max(b.0)));
            }
        }
        assert_eq!((verticals.len(), horizontals.len()), (7, 7));

        let min_of = |it: &mut dyn Iterator<Item = f32>| it.fold(f32::MAX, f32::min);
        let max_of = |it: &mut dyn Iterator<Item = f32>| it.fold(f32::MIN, f32::max);
        let (bottom, top) = (min_of(&mut horizontals.iter().map(|h| h.0)), max_of(&mut horizontals.iter().map(|h| h.0)));
        let (left, right) = (min_of(&mut verticals.iter().map(|v| v.0)), max_of(&mut verticals.iter().map(|v| v.0)));
        for &(x, lo, hi) in &verticals {
            assert!((lo - (bottom - 1.5)).abs() < 0.01, "vertical at x={x} starts at {lo}, bottom horizontal at {bottom}");
            assert!((hi - (top + 1.5)).abs() < 0.01, "vertical at x={x} ends at {hi}, top horizontal at {top}");
        }
        for &(y, lo, hi) in &horizontals {
            assert!((lo - (left - 1.5)).abs() < 0.01, "horizontal at y={y} starts at {lo}, left vertical at {left}");
            assert!((hi - (right + 1.5)).abs() < 0.01, "horizontal at y={y} ends at {hi}, right vertical at {right}");
        }
    }

    #[test]
    fn minimal_crops_print_page_to_contour_box() {
        use crate::geometry::MM;
        // "Minimal" shrinks the no-cut print page from the background size down to the
        // contour's bounding box (cropping, not scaling, the background).
        let page_media_box = |pdf: &[u8]| -> (f32, f32) {
            let doc = Document::load_mem(pdf).unwrap();
            let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
            let mb = doc.get_object(page_id).unwrap().as_dict().unwrap().get(b"MediaBox").unwrap().as_array().unwrap().clone();
            let n = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => panic!() };
            (n(&mb[2]) - n(&mb[0]), n(&mb[3]) - n(&mb[1]))
        };

        // Baseline: a no-cut page is the full background size.
        let base = Options { no_cut: true, ..Options::default() };
        let base_out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &base).expect("print gen should succeed");
        let (bw, bh) = page_media_box(&base_out.pdf);

        // Minimal: the page equals the contour box (8 x 6 mm), smaller than the card.
        let opts = Options {
            no_cut: true,
            minimal: true,
            minimal_width_mm: Some(8.0),
            minimal_height_mm: Some(6.0),
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts).expect("print gen should succeed");
        let (w, h) = page_media_box(&out.pdf);
        assert!((w - 8.0 * MM).abs() < 0.5, "minimal page width should equal the contour box");
        assert!((h - 6.0 * MM).abs() < 0.5, "minimal page height should equal the contour box");
        assert!(w < bw && h < bh, "minimal page should be smaller than the full background");
        assert_eq!(out.cards_per_page, 1);
    }

    #[test]
    fn minimal_combine_overlay_sits_at_cell_origin_not_offset() {
        // Regression: with both "Combină paginile" (combine) and "Minimal" on, the
        // page is cropped to the contour window (the card is shifted by -offset), so
        // the overlay contour must sit at the cell origin — not pushed by the contour
        // offset, which previously placed it off to the side.
        let contour = multi_page_pdf(&[(72.0, 72.0)]);
        let opts = Options {
            no_cut: true,
            combine: true,
            minimal: true,
            minimal_width_mm: Some(25.4),
            minimal_height_mm: Some(25.4),
            contour_offset_x_mm: 5.0,
            contour_offset_y_mm: 3.0,
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(&contour), &opts)
            .expect("minimal + combine should generate");

        // Pull the overlay XObject (page Resources/XObject/OV) and find the `cm`
        // immediately before `Do BGC` (the contour placement).
        let doc = Document::load_mem(&out.pdf).unwrap();
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        let page = doc.get_object(page_id).unwrap().as_dict().unwrap();
        let ov_ref = page.get(b"Resources").unwrap().as_dict().unwrap()
            .get(b"XObject").unwrap().as_dict().unwrap()
            .get(b"OV").unwrap().as_reference().unwrap();
        let ov = doc.get_object(ov_ref).unwrap().as_stream().unwrap();
        let content = ov.decompressed_content().unwrap_or_else(|_| ov.content.clone());
        let parsed = Content::decode(&content).unwrap();

        let n = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };
        let mut last_cm: Option<(f32, f32)> = None;
        let mut placement: Option<(f32, f32)> = None;
        for op in &parsed.operations {
            if op.operator == "cm" {
                last_cm = Some((n(&op.operands[4]), n(&op.operands[5])));
            } else if op.operator == "Do"
                && matches!(op.operands.first(), Some(Object::Name(name)) if name == b"BGC")
            {
                placement = last_cm;
                break;
            }
        }
        let (tx, ty) = placement.expect("overlay should place the BGC contour");
        assert!(tx.abs() < 0.5 && ty.abs() < 0.5, "overlay contour should sit at the cell origin, got ({tx}, {ty})");
    }

    #[test]
    fn minimal_bleed_extends_background_and_centers_contour() {
        use crate::geometry::MM;
        // With Minimal + a page gutter (Decalaj), the cropped background grows by a full
        // Decalaj per axis (0.5·Decalaj on each side) while the contour stays the same size and
        // is centred (bleed/2 of background on each side), so two neighbours fill a whole gap.
        let contour = multi_page_pdf(&[(72.0, 72.0)]);
        let opts = Options {
            no_cut: true,
            combine: true,
            minimal: true,
            minimal_width_mm: Some(25.4),
            minimal_height_mm: Some(25.4),
            offset_x_mm: 10.0, // bleed_x total = 10mm (5mm each side)
            offset_y_mm: 6.0,  // bleed_y total = 6mm (3mm each side)
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(&contour), &opts)
            .expect("minimal + bleed should generate");

        let doc = Document::load_mem(&out.pdf).unwrap();
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        let page = doc.get_object(page_id).unwrap().as_dict().unwrap();
        let n = |o: &Object| match o { Object::Real(v) => *v, Object::Integer(v) => *v as f32, _ => 0.0 };

        // Page = contour box + a full Decalaj per axis.
        let mb = page.get(b"MediaBox").unwrap().as_array().unwrap();
        let (pw, ph) = (n(&mb[2]) - n(&mb[0]), n(&mb[3]) - n(&mb[1]));
        assert!((pw - (25.4 + 10.0) * MM).abs() < 0.5, "page width should be contour + Decalaj X, got {pw}");
        assert!((ph - (25.4 + 6.0) * MM).abs() < 0.5, "page height should be contour + Decalaj Y, got {ph}");

        // The per-cell clip is the full enlarged cell (contour + Decalaj), so backgrounds tile
        // edge-to-edge and fully fill the gaps.
        let content_ref = page.get(b"Contents").unwrap().as_reference().unwrap();
        let content_stream = doc.get_object(content_ref).unwrap().as_stream().unwrap();
        let page_content = content_stream.decompressed_content().unwrap_or_else(|_| content_stream.content.clone());
        let page_ops = Content::decode(&page_content).unwrap();
        let clip = page_ops.operations.iter()
            .find(|op| op.operator == "re")
            .expect("minimal page should emit a clip rectangle");
        let (cw, ch) = (n(&clip.operands[2]), n(&clip.operands[3]));
        assert!((cw - (25.4 + 10.0) * MM).abs() < 0.5, "clip width should be contour + Decalaj X, got {cw}");
        assert!((ch - (25.4 + 6.0) * MM).abs() < 0.5, "clip height should be contour + Decalaj Y, got {ch}");

        // Overlay contour is centred: placed at (bleed/2) = (5mm, 3mm).
        let ov_ref = page.get(b"Resources").unwrap().as_dict().unwrap()
            .get(b"XObject").unwrap().as_dict().unwrap()
            .get(b"OV").unwrap().as_reference().unwrap();
        let ov = doc.get_object(ov_ref).unwrap().as_stream().unwrap();
        let content = ov.decompressed_content().unwrap_or_else(|_| ov.content.clone());
        let parsed = Content::decode(&content).unwrap();
        let mut last_cm: Option<(f32, f32)> = None;
        let mut placement: Option<(f32, f32)> = None;
        for op in &parsed.operations {
            if op.operator == "cm" {
                last_cm = Some((n(&op.operands[4]), n(&op.operands[5])));
            } else if op.operator == "Do"
                && matches!(op.operands.first(), Some(Object::Name(name)) if name == b"BGC")
            {
                placement = last_cm;
                break;
            }
        }
        let (tx, ty) = placement.expect("overlay should place the BGC contour");
        assert!((tx - 5.0 * MM).abs() < 0.5, "overlay X should be bleed/2 (5mm), got {tx}");
        assert!((ty - 3.0 * MM).abs() < 0.5, "overlay Y should be bleed/2 (3mm), got {ty}");
    }

    #[test]
    fn generate_print_pdf_accepts_ragged_rows() {
        // Rows with different field counts (one merged into a single field, the
        // next holding two) must not be rejected: the CSV reader is flexible and
        // each row is laid out on its own. Regression for the "found record with
        // 2 fields, but the previous record has 1 fields" generation error.
        let opts = Options::default();
        let out = generate_pdf(Some("1A 1\n2B\n3C 3\n"), BACKGROUND_PDF, None, &opts)
            .expect("ragged rows should generate without a CSV-length error");
        assert!(out.pdf.starts_with(b"%PDF"));
    }

    #[test]
    fn compute_cutting_metrics_applies_speed_corner_penalty_prep_and_travel_time() {
        let pm = PathMetrics { length: 100.0 * crate::geometry::MM, node_count: 4, sharp_turn_count: 4 };
        let opts = Options { cutting_speed_mm_s: 8.0, corner_penalty_s: 0.2, preparation_time_s: 60.0, travel_speed_mm_s: 16.0, ..Options::default() };

        let metrics = compute_cutting_metrics(&pm, &opts, 3, 2.0, 50.0);

        assert!((metrics.path_length_per_card_mm - 100.0).abs() < 1e-3);
        assert!((metrics.path_length_total_mm - 300.0).abs() < 1e-3);
        assert_eq!(metrics.node_count_per_card, 4);
        assert_eq!(metrics.node_count_total, 12);
        assert_eq!(metrics.sharp_turn_count_per_card, 4);
        assert_eq!(metrics.sharp_turn_count_total, 12);

        // per-card cutting: 100mm / 8mm/s + 4 turns * 0.2s = 12.5 + 0.8 = 13.3s
        // travel: (3 cards - 2 pages) = 1 travel move of 50mm / 16mm/s = 3.125s
        // total: 3 * 13.3 + 2 * 60 + 3.125 = 39.9 + 120 + 3.125 = 163.025s
        let expected_total = 163.025;
        assert!((metrics.time_cutting_total_s - expected_total).abs() < 1e-3);

        // per-card is the total averaged across all cards.
        let expected_per_card = expected_total / 3.0;
        assert!((metrics.time_cutting_per_card_s - expected_per_card).abs() < 1e-3);
    }

    #[test]
    fn generate_contour_pdf_with_measure_paths_includes_cutting_time() {
        let opts = Options { contour: true, measure_paths: true, ..Options::default() };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("contour generation should succeed");

        let per_card = out.time_cutting_per_card_s.expect("per-card cutting time should be set");
        let total = out.time_cutting_total_s.expect("total cutting time should be set");
        assert!(per_card >= 0.0);
        // Without CSV data, total cards falls back to a single sheet.
        assert!((total - per_card * out.cards_per_page as f32).abs() < 1e-2);
        assert!(total > opts.preparation_time_s);
    }

    #[test]
    fn generate_contour_pdf_scales_cutting_time_by_csv_record_count() {
        let opts = Options { contour: true, measure_paths: true, ..Options::default() };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("contour generation should succeed");
        let single_sheet_total = out.time_cutting_total_s.expect("total cutting time should be set");

        // Two sheets' worth of records (one row per card) should roughly
        // double the total cutting time, since two sheets need cutting.
        let csv_data = "1A 1\n".repeat(out.cards_per_page * 2);
        let out_two_sheets = generate_pdf(Some(&csv_data), BACKGROUND_PDF, None, &opts)
            .expect("contour generation should succeed");
        let two_sheets_total = out_two_sheets.time_cutting_total_s.expect("total cutting time should be set");

        assert!((two_sheets_total - single_sheet_total * 2.0).abs() < 1e-2);
    }

    #[test]
    fn grid_contour_with_measure_paths_reports_grid_metrics() {
        use crate::geometry::MM;
        // Regression for the "Măsoară traseele de tăiere shows only cards-per-page"
        // quirk: grid mode used to skip cutting metrics entirely. They now come from
        // the grid page's own line geometry.
        //
        // 15×15 mm card on a 100×100 mm sheet, no gutters or circles → a 6×6 grid
        // with 7 shared lines per axis (the 90 mm grid + 1.5 mm bleed on both ends,
        // so each line spans 93 mm).
        let opts = Options {
            contour: true,
            contour_as_grid: true,
            measure_paths: true,
            host_width_mm: 100.0,
            host_height_mm: 100.0,
            offset_x_mm: 0.0,
            offset_y_mm: 0.0,
            circle_diameter_mm: 0.0,
            ..Options::default()
        };
        let out = generate_pdf(None, BACKGROUND_PDF, None, &opts).expect("grid contour generation should succeed");
        assert_eq!(out.cards_per_page, 36);

        let total_len = out.path_length_total_mm.expect("grid metrics should include path length");
        assert!((total_len - 14.0 * 93.0).abs() < 0.5, "expected 14 lines × 93 mm, got {total_len}");
        assert_eq!(out.node_count_total, Some(28), "two nodes per line");
        assert_eq!(out.sharp_turn_count_total, Some(0), "straight grid lines have no sharp turns");
        let per_card_len = out.path_length_per_card_mm.unwrap();
        assert!((per_card_len - total_len / 36.0).abs() < 1e-3, "per-card length is the page total averaged");

        // Cutting time: length at cutting speed + one page prep + the serpentine
        // travel (one 90 mm grid span per axis) at travel speed. MM sanity-checks
        // the fixture really is metric (a wrong unit would break the 6×6 grid).
        assert!((15.0 * MM - 42.52).abs() < 0.01);
        let total_time = out.time_cutting_total_s.expect("grid metrics should include cutting time");
        let expected = 14.0 * 93.0 / opts.cutting_speed_mm_s
            + opts.preparation_time_s
            + 180.0 / opts.travel_speed_mm_s;
        assert!((total_time - expected).abs() < 1e-2, "expected {expected}s, got {total_time}s");
        let per_card_time = out.time_cutting_per_card_s.unwrap();
        assert!((per_card_time - total_time / 36.0).abs() < 1e-3);
    }

    #[test]
    fn compute_grid_cutting_metrics_mixes_full_and_partial_grid_sheets() {
        use crate::geometry::MM;
        // 10 cards at 4 per page → two full grid sheets plus a partial sheet of 2
        // cards, itself a grid page with its own (shorter) line geometry.
        let grid = contour::GridPageMetrics { length: 1000.0 * MM, node_count: 20, travel: 100.0 * MM };
        let partial = contour::GridPageMetrics { length: 600.0 * MM, node_count: 12, travel: 50.0 * MM };
        let opts = Options {
            cutting_speed_mm_s: 10.0,
            corner_penalty_s: 0.5,
            preparation_time_s: 30.0,
            travel_speed_mm_s: 20.0,
            contour_total_cards: Some(10),
            ..Options::default()
        };
        let layout = CardLayout {
            card_w: 40.0 * MM,
            card_h: 40.0 * MM,
            card_box: vec![],
            host_w: 100.0 * MM,
            host_h: 100.0 * MM,
            host_box: vec![],
            gutter_x: 10.0 * MM, // pitch = 50 mm
            gutter_y: 0.0,
            circle_r: 0.0,
            cols: 2,
            cards_per_page: 4,
            start_x: 0.0,
            start_y: 0.0,
        };

        let m = compute_grid_cutting_metrics(&grid, Some(&partial), &opts, 10, &layout);

        // 2 full grid pages + the partial one: 2·1000 + 600 = 2600 mm.
        assert!((m.path_length_total_mm - 2600.0).abs() < 1e-2);
        assert!((m.path_length_per_card_mm - 260.0).abs() < 1e-2);
        assert_eq!(m.node_count_total, 2 * 20 + 12);
        assert_eq!(m.sharp_turn_count_total, 0, "straight grid lines have no sharp turns");
        // cut 2600/10 + prep 3·30 + travel (2·100 + 50)/20
        let expected = 260.0 + 90.0 + 12.5;
        assert!((m.time_cutting_total_s - expected).abs() < 1e-2, "expected {expected}s, got {}", m.time_cutting_total_s);
        assert!((m.time_cutting_per_card_s - expected / 10.0).abs() < 1e-3);
    }

    // A single-page contour PDF whose stroked rectangle path (60x40) sits at (50,30)
    // inside a much larger 200x100 MediaBox — the "artwork with whitespace margins"
    // case `contour_trim_to_path` exists for.
    fn offset_path_contour_pdf() -> Vec<u8> {
        use lopdf::content::Operation;
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content = Content { operations: vec![
            Operation::new("re", vec![Object::Real(50.0), Object::Real(30.0), Object::Real(60.0), Object::Real(40.0)]),
            Operation::new("S", vec![]),
        ]};
        let content_id = doc.add_object(Stream::new(Dictionary::new(), content.encode().unwrap()));
        let mut page = Dictionary::new();
        page.set("Type", Object::Name(b"Page".to_vec()));
        page.set("Parent", Object::Reference(pages_id));
        page.set("Contents", Object::Reference(content_id));
        page.set("MediaBox", Object::Array(vec![Object::Real(0.0), Object::Real(0.0), Object::Real(200.0), Object::Real(100.0)]));
        let page_id = doc.add_object(Object::Dictionary(page));
        let mut pages = Dictionary::new();
        pages.set("Type", Object::Name(b"Pages".to_vec()));
        pages.set("Count", Object::Integer(1));
        pages.set("Kids", Object::Array(vec![Object::Reference(page_id)]));
        doc.objects.insert(pages_id, Object::Dictionary(pages));
        let mut cat = Dictionary::new();
        cat.set("Type", Object::Name(b"Catalog".to_vec()));
        cat.set("Pages", Object::Reference(pages_id));
        let cat_id = doc.add_object(Object::Dictionary(cat));
        doc.trailer.set("Root", Object::Reference(cat_id));
        let mut buf = Vec::new();
        doc.save_to(&mut buf).unwrap();
        buf
    }

    // Width of the contour cut page's `BG` Form XObject BBox in the generated PDF —
    // the size the contour is tiled at, which trimming should shrink to the artwork.
    fn cut_bg_form_box(pdf: &[u8]) -> (f32, f32) {
        let doc = Document::load_mem(pdf).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let page = doc.get_object(page_id).unwrap().as_dict().unwrap();
        let res = page.get(b"Resources").unwrap().as_dict().unwrap();
        let xobjs = res.get(b"XObject").unwrap().as_dict().unwrap();
        let bg_ref = xobjs.get(b"BG").unwrap().as_reference().unwrap();
        let bbox = doc.get_object(bg_ref).unwrap().as_stream().unwrap().dict.get(b"BBox").unwrap().as_array().unwrap();
        let n = |o: &Object| match o { Object::Integer(i) => *i as f32, Object::Real(r) => *r, _ => 0.0 };
        (n(&bbox[2]), n(&bbox[3]))
    }

    #[test]
    fn contour_trim_to_path_sizes_cut_by_artwork_not_page() {
        let contour = offset_path_contour_pdf();

        // Page size (default): the cut is tiled at the full 200x100 MediaBox.
        let untrimmed = Options { contour: true, no_cut: true, ..Options::default() };
        let out = generate_pdf(None, &contour, None, &untrimmed).expect("untrimmed contour should generate");
        let (w, h) = cut_bg_form_box(&out.pdf);
        assert!((w - 200.0).abs() < 0.01 && (h - 100.0).abs() < 0.01, "page size expected, got {w}x{h}");

        // Trim to path: shrinks to the artwork box (60x40 grown by the default 1pt
        // line width = 61x41), proving the content was both resized and re-originated.
        let trimmed = Options { contour: true, no_cut: true, contour_trim_to_path: true, ..Options::default() };
        let out = generate_pdf(None, &contour, None, &trimmed).expect("trimmed contour should generate");
        let (w, h) = cut_bg_form_box(&out.pdf);
        assert!((w - 61.0).abs() < 0.01 && (h - 41.0).abs() < 0.01, "trimmed artwork size expected, got {w}x{h}");
    }

    #[test]
    fn generate_print_pdf_omits_cutting_time_even_with_measure_paths() {
        let opts = Options { measure_paths: true, ..Options::default() };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts).expect("print generation should succeed");

        // Cutting-time and path metrics describe the contour PDF, not the
        // print sheet, so the print branch never reports them.
        assert!(out.path_length_per_card_mm.is_none());
        assert!(out.path_length_total_mm.is_none());
        assert!(out.node_count_per_card.is_none());
        assert!(out.node_count_total.is_none());
        assert!(out.sharp_turn_count_per_card.is_none());
        assert!(out.sharp_turn_count_total.is_none());
        assert!(out.time_cutting_per_card_s.is_none());
        assert!(out.time_cutting_total_s.is_none());
    }

    #[test]
    fn generate_print_pdf_with_card_size_override() {
        let opts = Options {
            card_width_mm: Some(100.0),
            card_height_mm: Some(60.0),
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("resized generation should succeed");
        assert!(out.pdf.starts_with(b"%PDF"));
        assert!(out.cards_per_page >= 1);
    }

    #[test]
    fn generate_print_pdf_requires_csv_data_unless_contour() {
        let opts = Options::default();
        let err = generate_pdf(None, BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("csv data is required"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words() {
        let opts = Options { font_sizes: vec![9.0], text_y_mm: vec![10.0], ..Options::default() };
        let err = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("word(s)"));
    }

    // 3-word base options used to test bounds checks for fields configured
    // with exactly 2 entries (i.e. fewer than the 3 words in the CSV row).
    fn three_word_options() -> Options {
        Options {
            font_sizes: vec![9.0, 9.0, 9.0],
            text_y_mm: vec![10.0, 10.0, 10.0],
            ..Options::default()
        }
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_fonts() {
        let opts = Options {
            font_data: vec![MONTSERRAT_BOLD_TTF.to_vec(), MONTSERRAT_BOLD_TTF.to_vec()],
            ..three_word_options()
        };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("font(s)"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_align() {
        let opts = Options { align: vec![TextAlign::Left, TextAlign::Right], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("alignment(s)"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_x() {
        let opts = Options { text_x_mm: vec![5.0], ..Options::default() };
        let err = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("x-position(s)"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_colors() {
        let opts = Options {
            text_colors: vec![parse_color("#FF0000").unwrap(), parse_color("#00FF00").unwrap()],
            ..three_word_options()
        };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("text color(s)"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_rotations() {
        let opts = Options { text_rotations: vec![10.0, 20.0], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("text rotation(s)"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_flip_x() {
        let opts = Options { text_flip_x: vec![true, false], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-flip-x"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_flip_y() {
        let opts = Options { text_flip_y: vec![true, false], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-flip-y"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_backgrounds() {
        let opts = Options {
            text_backgrounds: vec![parse_color_or_none("#FF0000").unwrap(), parse_color_or_none("none").unwrap()],
            ..three_word_options()
        };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-backgrounds value"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_background_widths() {
        let opts = Options { text_background_widths_mm: vec![10.0, 20.0], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-backgrounds-widths"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_background_alphas() {
        let opts = Options { text_background_alphas: vec![0.5, 1.0], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-backgrounds-alphas"));
    }

    #[test]
    fn generate_print_pdf_with_combine_overlay() {
        let opts = Options { combine: true, ..Options::default() };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(BACKGROUND_PDF), &opts)
            .expect("combine generation should succeed");

        assert!(out.pdf.starts_with(b"%PDF"));
    }

    #[test]
    fn combine_overlay_last_page_uses_partial_grid() {
        // The `OV` overlay Form on a print page, and its count of `Do /BGC` cells.
        fn page_overlay(doc: &Document, page_id: lopdf::ObjectId) -> (lopdf::ObjectId, usize) {
            let ov_ref = doc.get_object(page_id).unwrap().as_dict().unwrap()
                .get(b"Resources").unwrap().as_dict().unwrap()
                .get(b"XObject").unwrap().as_dict().unwrap()
                .get(b"OV").unwrap().as_reference().unwrap();
            let ov = doc.get_object(ov_ref).unwrap().as_stream().unwrap();
            let content = ov.decompressed_content().unwrap_or_else(|_| ov.content.clone());
            let parsed = Content::decode(&content).unwrap();
            let cells = parsed.operations.iter().filter(|op| {
                op.operator == "Do" && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"BGC")
            }).count();
            (ov_ref, cells)
        }

        let base = Options { combine: true, ..Options::default() };
        let cpp = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(BACKGROUND_PDF), &base)
            .expect("combine generation should succeed").cards_per_page;
        assert!(cpp > 2, "test needs more than 2 cells per page (got {cpp})");

        // One full page plus 2 cards → the 2nd print page's overlay must tile only 2 cells.
        let csv: String = (0..cpp + 2).map(|i| format!("C{i} {i}\n")).collect();
        let out = generate_pdf(Some(&csv), BACKGROUND_PDF, Some(BACKGROUND_PDF), &base).unwrap();
        let doc = Document::load_mem(&out.pdf).unwrap();
        let pages: Vec<_> = doc.get_pages().into_values().collect();
        assert_eq!(pages.len(), 2, "cpp + 2 cards should span two print pages");

        let (full_ov, full_cells) = page_overlay(&doc, pages[0]);
        let (partial_ov, partial_cells) = page_overlay(&doc, pages[1]);
        assert_eq!(full_cells, cpp, "first page overlay tiles the full grid");
        assert_eq!(partial_cells, 2, "last page overlay tiles only the 2 existing cards");
        assert_ne!(full_ov, partial_ov, "the partial overlay is a distinct Form XObject");
    }

    #[test]
    fn combine_overlay_drops_circles_when_the_cut_does() {
        // The alignment overlay must show what the cut sheet actually contains: with
        // "Nu desena cercurile" it draws no circles either, instead of stamping a second
        // copy over the print page's own. The print page keeps its (printable) circles,
        // and the overlay's card placements are untouched — only the drawing is skipped.
        fn overlay_ops(pdf: &[u8]) -> Vec<Operation> {
            let doc = Document::load_mem(pdf).unwrap();
            let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
            let ov_ref = doc.get_object(page_id).unwrap().as_dict().unwrap()
                .get(b"Resources").unwrap().as_dict().unwrap()
                .get(b"XObject").unwrap().as_dict().unwrap()
                .get(b"OV").unwrap().as_reference().unwrap();
            let ov = doc.get_object(ov_ref).unwrap().as_stream().unwrap();
            let content = ov.decompressed_content().unwrap_or_else(|_| ov.content.clone());
            Content::decode(&content).unwrap().operations
        }

        let base = Options { combine: true, ..Options::default() };
        let with_circles = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(BACKGROUND_PDF), &base)
            .expect("combine generation should succeed");
        let out = generate_pdf(
            Some("1A 1\n"),
            BACKGROUND_PDF,
            Some(BACKGROUND_PDF),
            &Options { no_circles: true, ..base },
        ).expect("combine generation should succeed");

        // The circles are the overlay's only fills, so `f` disappears entirely.
        let ops = overlay_ops(&out.pdf);
        assert!(
            !ops.iter().any(|op| op.operator == "f"),
            "the overlay must not draw the registration circles",
        );
        assert!(
            overlay_ops(&with_circles.pdf).iter().any(|op| op.operator == "f"),
            "without the option the overlay still draws them",
        );

        // Same tiling: every overlaid cell stays exactly where it was.
        let placements = |ops: &[Operation]| ops.iter()
            .filter(|op| op.operator == "cm")
            .map(|op| format!("{:?}", op.operands))
            .collect::<Vec<_>>();
        assert_eq!(
            placements(&ops),
            placements(&overlay_ops(&with_circles.pdf)),
            "overlay cell positions must not move",
        );

        // The print page itself keeps drawing its own circles.
        let doc = Document::load_mem(&out.pdf).unwrap();
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        let page_ops = Content::decode(&doc.get_page_content(page_id).unwrap()).unwrap().operations;
        assert!(
            page_ops.iter().any(|op| op.operator == "f"),
            "the print page keeps its own printable circles",
        );
    }

    #[test]
    fn combine_overlay_spin_reorigins_to_the_footprint() {
        // Spin the overlaid contour 30° with a web-sent footprint: the contour Form
        // must bake the footprint re-origin, the spin, and the un-spun box kept as a
        // precise clip — the same treatment the standalone cut gets, so both land at
        // the same spot un-clipped.
        let mm = crate::geometry::MM;
        let w = 15.0 * mm; // BACKGROUND_PDF is a 15x15mm page
        let m = crate::geometry::word_transform(30.0, false, false, w / 2.0, w / 2.0).unwrap();
        let (bx0, by0, bx1, by1) = crate::geometry::rect_transform_bbox(&m, w, w);
        let opts = Options {
            combine: true,
            contour_spin_deg: 30.0,
            contour_footprint_left_mm: Some(bx0 / mm),
            contour_footprint_bottom_mm: Some(by0 / mm),
            contour_footprint_width_mm: Some((bx1 - bx0) / mm),
            contour_footprint_height_mm: Some((by1 - by0) / mm),
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(BACKGROUND_PDF), &opts)
            .expect("combine with spin should generate");
        let doc = Document::load_mem(&out.pdf).unwrap();
        let needle_translate = format!("1 0 0 1 {:.4} {:.4} cm", -bx0, -by0);
        let needle_clip = format!("0 0 {w:.4} {w:.4} re W n");
        let found = doc.objects.values().any(|o| matches!(o, Object::Stream(s) if {
            let c = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            let c = String::from_utf8_lossy(&c);
            c.contains(&needle_translate) && c.contains(&needle_clip)
        }));
        assert!(found, "expected the overlay contour Form to bake re-origin + spin + box clip");
    }

    #[test]
    fn generate_print_pdf_with_styling_options() {
        let opts = Options {
            align: vec![TextAlign::Left, TextAlign::Right],
            text_colors: vec![
                parse_color("#FF0000").unwrap(),
                parse_color("0:0:0:1").unwrap(),
            ],
            text_rotations: vec![15.0],
            text_flip_x: vec![true, false],
            text_flip_y: vec![false, true],
            text_backgrounds: vec![
                parse_color_or_none("#FFFF00").unwrap(),
                parse_color_or_none("none").unwrap(),
            ],
            text_background_padding_mm: 1.0,
            text_background_widths_mm: vec![40.0, 5.0],
            text_background_alphas: vec![0.3, 1.0],
            debug: true,
            safe_margin_mm: 5.0,
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("styled generation should succeed");

        assert!(out.pdf.starts_with(b"%PDF"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_contours() {
        let opts = Options {
            text_contour_colors: vec![parse_color_or_none("#FF0000").unwrap(), parse_color_or_none("none").unwrap()],
            ..three_word_options()
        };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-contours value"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_contour_widths() {
        let opts = Options { text_contour_widths_mm: vec![0.25, 0.5], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-contour-widths"));
    }

    // Find the first card Form XObject (the one referencing the "BG"
    // background XObject) and return its decoded content operations.
    fn first_card_operations(pdf: &[u8]) -> Vec<Operation> {
        let doc = Document::load_mem(pdf).expect("pdf should parse");
        for object in doc.objects.values() {
            if let Object::Stream(stream) = object {
                if stream.dict.get(b"Subtype").and_then(Object::as_name_str).ok() != Some("Form") {
                    continue;
                }
                let Ok(resources) = stream.dict.get(b"Resources").and_then(Object::as_dict) else { continue };
                let Ok(xobjects) = resources.get(b"XObject").and_then(Object::as_dict) else { continue };
                if xobjects.has(b"BG") {
                    return stream.decode_content().expect("content should decode").operations;
                }
            }
        }
        panic!("no card form XObject found");
    }

    // Find the first card Form XObject's `/Resources /ExtGState` dictionary.
    fn first_card_ext_gstates(pdf: &[u8]) -> Dictionary {
        let doc = Document::load_mem(pdf).expect("pdf should parse");
        for object in doc.objects.values() {
            if let Object::Stream(stream) = object {
                if stream.dict.get(b"Subtype").and_then(Object::as_name_str).ok() != Some("Form") {
                    continue;
                }
                let Ok(resources) = stream.dict.get(b"Resources").and_then(Object::as_dict) else { continue };
                let Ok(xobjects) = resources.get(b"XObject").and_then(Object::as_dict) else { continue };
                if !xobjects.has(b"BG") {
                    continue;
                }
                return resources.get(b"ExtGState").and_then(Object::as_dict).cloned().unwrap_or_default();
            }
        }
        panic!("no card form XObject found");
    }

    // --- "Neimprimabil" (Options::unprintable) ---

    // The OCG object ids listed in the catalog's OCProperties /OCGs.
    fn ocg_ids(doc: &Document) -> Vec<lopdf::ObjectId> {
        let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        doc.get_object(catalog_id).unwrap().as_dict().unwrap()
            .get(b"OCProperties").expect("OCProperties")
            .as_dict().unwrap().get(b"OCGs").unwrap().as_array().unwrap()
            .iter().map(|o| o.as_reference().unwrap()).collect()
    }

    fn print_state(doc: &Document, ocg: lopdf::ObjectId) -> Vec<u8> {
        doc.get_object(ocg).unwrap().as_dict().unwrap()
            .get(b"Usage").unwrap().as_dict().unwrap()
            .get(b"Print").unwrap().as_dict().unwrap()
            .get(b"PrintState").unwrap().as_name().unwrap().to_vec()
    }

    // Every page's content, concatenated the way a viewer reads a /Contents array.
    fn page_content(doc: &Document, page_id: lopdf::ObjectId) -> String {
        String::from_utf8_lossy(&doc.get_page_content(page_id).unwrap()).into_owned()
    }

    fn assert_pages_wrapped_in_view_only_layer(doc: &Document) {
        let ocgs = ocg_ids(doc);
        assert!(
            ocgs.iter().any(|id| print_state(doc, *id) == b"OFF"),
            "a layer with PrintState OFF should exist"
        );
        let pages = doc.get_pages();
        assert!(!pages.is_empty());
        for page_id in pages.values() {
            let props = doc.get_object(*page_id).unwrap().as_dict().unwrap()
                .get(b"Resources").unwrap().as_dict().unwrap()
                .get(b"Properties").expect("page maps the layer").as_dict().unwrap();
            let layer = props.get(b"OCU").expect("OCU property").as_reference().unwrap();
            assert_eq!(print_state(doc, layer), b"OFF");

            let content = page_content(doc, *page_id);
            assert!(content.trim_start().starts_with("/OC /OCU BDC"), "content opens the layer");
            assert!(content.trim_end().ends_with("EMC"), "content closes the layer");
        }
    }

    #[test]
    fn unprintable_wraps_every_page_in_a_view_only_layer() {
        let opts = Options { unprintable: true, ..Options::default() };
        let out = generate_pdf(Some("1A 1\n2B 2\n"), BACKGROUND_PDF, None, &opts).expect("unprintable run");
        assert_pages_wrapped_in_view_only_layer(&Document::load_mem(&out.pdf).unwrap());
    }

    #[test]
    fn printing_stays_allowed_without_the_unprintable_option() {
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &Options::default()).unwrap();
        let doc = Document::load_mem(&out.pdf).unwrap();
        let catalog_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        assert!(doc.get_object(catalog_id).unwrap().as_dict().unwrap().get(b"OCProperties").is_err());
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        assert!(!page_content(&doc, page_id).contains("BDC"));
    }

    #[test]
    fn unprintable_keeps_the_combine_overlay_layer_too() {
        let opts = Options { combine: true, unprintable: true, ..Options::default() };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, Some(BACKGROUND_PDF), &opts).expect("combine + unprintable");
        let doc = Document::load_mem(&out.pdf).unwrap();
        assert_eq!(ocg_ids(&doc).len(), 2, "overlay layer and print layer are both declared");
        assert_pages_wrapped_in_view_only_layer(&doc);
        // The overlay's own marked content is still there, nested inside the print layer.
        let (_, page_id) = doc.get_pages().into_iter().next().unwrap();
        assert!(page_content(&doc, page_id).contains("/OC /MC0 BDC"));
    }

    #[test]
    fn unprintable_covers_every_page_of_a_joined_multi_background_run() {
        let bg = multi_page_pdf(&[(72.0, 72.0), (144.0, 100.0)]);
        let opts = Options { no_cut: true, unprintable: true, ..Options::default() };
        let out = generate_pdf_multi_background(Some("1A 1\n"), &bg, None, &opts).expect("joined run");
        let doc = Document::load_mem(&out.pdf).unwrap();
        assert_eq!(doc.get_pages().len(), 2);
        assert_eq!(ocg_ids(&doc).len(), 1, "one shared layer, not one per run");
        assert_pages_wrapped_in_view_only_layer(&doc);
    }

    #[test]
    fn unprintable_covers_a_sequential_background_run() {
        let bg = multi_page_pdf(&[(72.0, 72.0), (72.0, 72.0)]);
        let opts = Options { unprintable: true, ..Options::default() };
        let out = generate_pdf_sequential_background(Some("A\nB\n"), &bg, &opts).expect("sequential run");
        assert_pages_wrapped_in_view_only_layer(&Document::load_mem(&out.pdf).unwrap());
    }

    #[test]
    fn the_contour_pdf_ignores_unprintable() {
        let plain = generate_pdf(None, BACKGROUND_PDF, None, &Options { contour: true, ..Options::default() }).unwrap();
        let flagged = generate_pdf(None, BACKGROUND_PDF, None, &Options { contour: true, unprintable: true, ..Options::default() }).unwrap();
        assert_eq!(plain.pdf, flagged.pdf, "the cutter's file must not change");
    }

    #[test]
    fn skip_codes_keeps_imposition_but_draws_no_text() {
        // "Nu printa codurile": the run with `skip_codes` must produce the same
        // imposition (pages, card forms, BG cells) as the normal run, with no
        // text operators anywhere in the cards.
        let base = Options { font_sizes: vec![9.0], text_y_mm: vec![10.0], ..Options::default() };
        let csv = "abc\ndef\nghi\n";
        let with = generate_pdf(Some(csv), BACKGROUND_PDF, None, &base).expect("normal run");
        let without = generate_pdf(Some(csv), BACKGROUND_PDF, None, &Options { skip_codes: true, ..base.clone() })
            .expect("skip_codes run");

        let pages = |pdf: &[u8]| Document::load_mem(pdf).unwrap().get_pages().len();

        let cards_with = card_operations(&with.pdf);
        let cards_without = card_operations(&without.pdf);
        assert_eq!(cards_without.len(), cards_with.len(), "same card count");
        assert_eq!(pages(&without.pdf), pages(&with.pdf), "same page count");

        assert!(
            cards_with.iter().flatten().any(|op| op.operator == "Tj" || op.operator == "TJ"),
            "normal run draws text"
        );
        for ops in &cards_without {
            assert!(ops.iter().any(|op| op.operator == "Do"), "BG cell still drawn");
            assert!(
                ops.iter().all(|op| op.operator != "Tj" && op.operator != "TJ" && op.operator != "Tf"),
                "no text operators with skip_codes"
            );
        }

        // Per-word config validation is moot without codes: a row with more
        // words than configured sizes fails normally but passes with skip_codes.
        let ragged = Options { font_sizes: vec![9.0], text_y_mm: vec![10.0], ..Options::default() };
        assert!(generate_pdf(Some("a b c\n"), BACKGROUND_PDF, None, &ragged).is_err());
        let ok = generate_pdf(Some("a b c\n"), BACKGROUND_PDF, None, &Options { skip_codes: true, ..ragged });
        assert!(ok.is_ok(), "skip_codes ignores per-word config mismatches");
    }

    // All card Form XObjects in a generated PDF (identified by the BG cell in their
    // resources), decoded to their operation lists.
    fn card_operations(pdf: &[u8]) -> Vec<Vec<Operation>> {
        let doc = Document::load_mem(pdf).expect("pdf should parse");
        let mut all = Vec::new();
        for object in doc.objects.values() {
            if let Object::Stream(stream) = object {
                if stream.dict.get(b"Subtype").and_then(Object::as_name_str).ok() != Some("Form") {
                    continue;
                }
                let Ok(resources) = stream.dict.get(b"Resources").and_then(Object::as_dict) else { continue };
                let Ok(xobjects) = resources.get(b"XObject").and_then(Object::as_dict) else { continue };
                if xobjects.has(b"BG") {
                    all.push(stream.decode_content().expect("content should decode").operations);
                }
            }
        }
        all
    }

    #[test]
    fn qr_position_draws_modules_instead_of_glyphs() {
        // Two positions on the card: the first stays text, the second becomes a QR.
        let opts = Options {
            font_sizes: vec![9.0, 9.0],
            text_y_mm: vec![10.0, 2.0],
            code_kinds: vec![CodeKind::Text, CodeKind::Qr],
            qr_sizes_mm: vec![0.0, 8.0],
            ..Options::default()
        };
        let out = generate_pdf(Some("AB12 AB12\n"), BACKGROUND_PDF, None, &opts).expect("print gen should succeed");
        let cards = card_operations(&out.pdf);
        assert_eq!(cards.len(), 1);
        let ops = &cards[0];

        // The text position still emits a glyph run...
        assert_eq!(ops.iter().filter(|op| op.operator == "Tj").count(), 1, "one text code");
        // ...and the QR position emits many filled rectangles and no second run.
        let rects = ops.iter().filter(|op| op.operator == "re").count();
        assert!(rects > 20, "expected a module grid, got {rects} rectangles");
        assert!(ops.iter().any(|op| op.operator == "f"), "modules are filled");
        assert_eq!(out.symbol_failure_count, 0);

        // The graphics state must come back balanced: an unmatched `q` in the QR
        // branch would leak its colour and transform onto whatever is drawn next.
        let mut depth = 0i32;
        for op in ops {
            match op.operator.as_str() {
                "q" => depth += 1,
                "Q" => depth -= 1,
                _ => {}
            }
            assert!(depth >= 0, "more Q than q");
        }
        assert_eq!(depth, 0, "unbalanced q/Q on the card");
    }

    #[test]
    fn qr_payload_template_wraps_the_code() {
        // The symbol for a templated payload differs from the bare code's, which is
        // what proves the template reached the encoder (the module count grows with
        // the longer URL).
        let base = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![5.0],
            code_kinds: vec![CodeKind::Qr],
            qr_sizes_mm: vec![12.0],
            ..Options::default()
        };
        let bare = generate_pdf(Some("AB12\n"), BACKGROUND_PDF, None, &base).unwrap();
        let templated = generate_pdf(
            Some("AB12\n"),
            BACKGROUND_PDF,
            None,
            &Options { payload_templates: vec!["https://example.ro/verify?c={code}".to_string()], ..base.clone() },
        )
        .unwrap();

        let count = |pdf: &[u8]| card_operations(pdf)[0].iter().filter(|op| op.operator == "re").count();
        assert_ne!(count(&bare.pdf), count(&templated.pdf), "the template must change the symbol");
    }

    #[test]
    fn qr_with_an_unencodable_payload_is_reported_not_fatal() {
        // Far past the largest symbol's capacity: the job still succeeds, the row is
        // reported, and that card simply has no QR on it.
        let opts = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![5.0],
            code_kinds: vec![CodeKind::Qr],
            qr_sizes_mm: vec![12.0],
            payload_templates: vec![format!("{}{{code}}", "x".repeat(3000))],
            ..Options::default()
        };
        let out = generate_pdf(Some("AB12\n"), BACKGROUND_PDF, None, &opts).expect("job should still succeed");
        assert_eq!(out.symbol_failure_count, 1);
        let (row, reason) = &out.symbol_failure_samples[0];
        assert_eq!(row, "AB12");
        assert!(reason.contains("too long"), "the reason reaches the caller: {reason}");
        let ops = &card_operations(&out.pdf)[0];
        assert!(ops.iter().all(|op| op.operator != "Tj"), "the QR replaced the text, so no glyphs either");
        assert!(ops.iter().filter(|op| op.operator == "re").count() < 5, "no module grid drawn");
    }

    #[test]
    fn barcode_position_draws_bars_instead_of_glyphs() {
        // Two positions: the first stays text, the second becomes a Code 128 barcode.
        let opts = Options {
            font_sizes: vec![9.0, 9.0],
            text_y_mm: vec![10.0, 2.0],
            code_kinds: vec![CodeKind::Text, CodeKind::Barcode],
            barcode_symbologies: vec![Symbology::Code128],
            barcode_widths_mm: vec![12.0],
            barcode_heights_mm: vec![4.0],
            ..Options::default()
        };
        let out = generate_pdf(Some("AB12 AB12\n"), BACKGROUND_PDF, None, &opts).expect("print gen should succeed");
        let cards = card_operations(&out.pdf);
        assert_eq!(cards.len(), 1);
        let ops = &cards[0];

        assert_eq!(ops.iter().filter(|op| op.operator == "Tj").count(), 1, "one text code");
        let bars: Vec<_> = ops.iter().filter(|op| op.operator == "re").collect();
        assert!(bars.len() > 10, "expected a bar pattern, got {} rectangles", bars.len());
        assert_eq!(out.symbol_failure_count, 0);

        // Every bar is the same height (the rectangle's), which is what makes it a 1D
        // symbol rather than a grid.
        let height = |op: &&Operation| match &op.operands[3] {
            Object::Real(v) => *v,
            o => panic!("unexpected {o:?}"),
        };
        let h0 = height(&bars[0]);
        assert!(bars.iter().all(|op| (height(op) - h0).abs() < 1e-3), "all bars share one height");
        assert!((h0 - 4.0 * crate::geometry::MM).abs() < 1e-3, "bars span the configured height, got {h0}");

        let mut depth = 0i32;
        for op in ops {
            match op.operator.as_str() {
                "q" => depth += 1,
                "Q" => depth -= 1,
                _ => {}
            }
            assert!(depth >= 0, "more Q than q");
        }
        assert_eq!(depth, 0, "unbalanced q/Q on the card");
    }

    #[test]
    fn a_barcode_the_symbology_cannot_encode_is_reported_with_its_reason() {
        // EAN-13 against alphanumeric codes: every row fails, and the job must still
        // produce a file that says why rather than dying or going silently blank.
        let opts = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![5.0],
            code_kinds: vec![CodeKind::Barcode],
            barcode_symbologies: vec![Symbology::Ean13],
            barcode_widths_mm: vec![12.0],
            barcode_heights_mm: vec![4.0],
            ..Options::default()
        };
        let out = generate_pdf(Some("AB12QT\nCD34RS\n"), BACKGROUND_PDF, None, &opts).expect("job should still succeed");
        assert_eq!(out.symbol_failure_count, 2, "both rows failed");
        assert_eq!(out.symbol_failure_samples.len(), 2, "both are distinct");
        let (row, reason) = &out.symbol_failure_samples[0];
        assert_eq!(row, "AB12QT");
        assert!(reason.contains("EAN-13") && reason.contains("not all digits"), "{reason}");
        // ...and nothing was drawn for them.
        assert!(card_operations(&out.pdf)[0].iter().filter(|op| op.operator == "re").count() < 5);
    }

    #[test]
    fn a_numeric_code_source_makes_ean13_work_end_to_end() {
        // The configuration EAN-13 actually needs: 12 numeric digits per row.
        let opts = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![5.0],
            code_kinds: vec![CodeKind::Barcode],
            barcode_symbologies: vec![Symbology::Ean13],
            barcode_widths_mm: vec![13.0],
            barcode_heights_mm: vec![5.0],
            ..Options::default()
        };
        let out = generate_pdf(Some("750103131130\n"), BACKGROUND_PDF, None, &opts).expect("print gen should succeed");
        assert_eq!(out.symbol_failure_count, 0);
        assert!(card_operations(&out.pdf)[0].iter().filter(|op| op.operator == "re").count() > 10);
    }

    #[test]
    fn qr_needs_no_font_and_honors_its_background() {
        // A QR-only card must not require a font, and must paint the background
        // rectangle behind the symbol (the quiet zone that makes it scannable).
        let opts = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![5.0],
            code_kinds: vec![CodeKind::Qr],
            qr_sizes_mm: vec![10.0],
            text_backgrounds: vec![Some(TextColor::Rgb(1.0, 1.0, 1.0))],
            text_background_padding_mm: 0.0,
            ..Options::default()
        };
        let out = generate_pdf(Some("AB12\n"), BACKGROUND_PDF, None, &opts).expect("print gen should succeed");
        let ops = &card_operations(&out.pdf)[0];

        // A white background rect exactly the size of the square, drawn before the
        // modules (the first `rg` on the card is the background's).
        let first_rect = ops.iter().find(|op| op.operator == "re").expect("a rectangle is drawn");
        let side = 10.0 * crate::geometry::MM;
        let w = match &first_rect.operands[2] { Object::Real(v) => *v, o => panic!("unexpected {o:?}") };
        let h = match &first_rect.operands[3] { Object::Real(v) => *v, o => panic!("unexpected {o:?}") };
        assert!((w - side).abs() < 1e-3 && (h - side).abs() < 1e-3, "background frames the square: {w}x{h}");
    }

    #[test]
    fn diacritics_are_written_as_font_glyph_ids() {
        // Render a word with Romanian diacritics and confirm the content stream
        // writes 2-byte glyph IDs (Identity-H), not raw UTF-8 bytes — the latter
        // is what made diacritics garble under the old simple WinAnsi font. The
        // IDs are those of the embedded *subset*, so they are read back through the
        // font's own ToUnicode map, the way a viewer's copy-and-paste does.
        let opts = Options { font_sizes: vec![9.0], text_y_mm: vec![10.0], ..Options::default() };
        let out = generate_pdf(Some("mușchi\n"), BACKGROUND_PDF, None, &opts).expect("generation should succeed");

        let ops = first_card_operations(&out.pdf);
        let tj = ops.iter().find(|op| op.operator == "Tj").expect("a Tj text op");
        let Object::String(bytes, _) = &tj.operands[0] else { panic!("Tj operand should be a string") };
        assert_eq!(bytes.len(), "mușchi".chars().count() * 2, "two bytes per glyph");

        let doc = Document::load_mem(&out.pdf).unwrap();
        let type0 = doc
            .objects
            .values()
            .filter_map(|o| o.as_dict().ok())
            .find(|d| d.get(b"Subtype").and_then(|o| o.as_name()).is_ok_and(|n| n == b"Type0"))
            .expect("an embedded Type0 font");
        let tu = doc.get_object(type0.get(b"ToUnicode").unwrap().as_reference().unwrap()).unwrap();
        let cmap = String::from_utf8(tu.as_stream().unwrap().decompressed_content().unwrap()).unwrap();
        let mut map = std::collections::HashMap::new();
        for line in cmap.lines().filter(|l| l.starts_with('<') && l.matches('<').count() == 2) {
            let mut parts = line.split(['<', '>']).filter(|p| !p.trim().is_empty());
            let cid = u16::from_str_radix(parts.next().unwrap(), 16).unwrap();
            let cp = u32::from_str_radix(parts.next().unwrap(), 16).unwrap();
            map.insert(cid, char::from_u32(cp).unwrap());
        }
        let text: String = bytes
            .chunks(2)
            .map(|p| {
                let cid = (u16::from(p[0]) << 8) | u16::from(p[1]);
                assert_ne!(cid, 0, "no glyph may fall to .notdef");
                map[&cid]
            })
            .collect();
        assert_eq!(text, "mușchi");
    }

    #[test]
    fn a_cff_otf_font_is_embedded_as_a_subset_and_the_pdf_is_1_6() {
        let otf = include_bytes!("../assets/fonts/test/NimbusSans-Regular.otf");
        let opts = Options {
            font_sizes: vec![9.0],
            text_y_mm: vec![5.0],
            font_data: vec![otf.to_vec()],
            text_colors: vec![parse_color_or_none("#FF0000").unwrap().unwrap()],
            ..Options::default()
        };
        let out = generate_pdf(Some("mușchi\nțară\n"), BACKGROUND_PDF, None, &opts).expect("generation should succeed");
        if let Ok(dir) = std::env::var("PDFCODES_DUMP_DIR") {
            std::fs::write(format!("{dir}/cff-codes.pdf"), &out.pdf).unwrap();
        }
        assert!(out.pdf.starts_with(b"%PDF-1.6"), "FontFile3 /OpenType needs PDF 1.6");
        let doc = Document::load_mem(&out.pdf).unwrap();
        let file = doc
            .objects
            .values()
            .filter_map(|o| o.as_dict().ok())
            .find_map(|d| d.get(b"FontFile3").ok())
            .expect("a FontFile3 font program");
        let bytes = doc.get_object(file.as_reference().unwrap()).unwrap().as_stream().unwrap().decompressed_content().unwrap();
        assert_eq!(&bytes[..4], b"OTTO");
        assert!(bytes.len() < otf.len() / 2, "only the used glyphs are embedded");
    }

    #[test]
    fn generate_print_pdf_with_text_contour_draws_stroke_as_separate_pass() {
        let opts = Options {
            text_contour_colors: vec![parse_color_or_none("#FF0000").unwrap()],
            text_contour_widths_mm: vec![0.5],
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("contoured generation should succeed");

        let operations = first_card_operations(&out.pdf);

        let rg = operations.iter().find(|op| op.operator == "RG").expect("RG operator should be present");
        assert_eq!(rg.operands, vec![Object::Integer(1), Object::Integer(0), Object::Integer(0)]);

        let w = operations.iter().find(|op| op.operator == "w").expect("w operator should be present");
        assert_eq!(w.operands, vec![Object::Real(0.5 * crate::geometry::MM)]);

        // Each word's fill text is drawn in one pass (Tr 0), the contour
        // stroke in a separate pass (Tr 1), so each can have its own
        // ExtGState/blend mode. The default options lay out 2 words.
        let tr = operations.iter().filter(|op| op.operator == "Tr").map(|op| op.operands.clone()).collect::<Vec<_>>();
        assert_eq!(tr, vec![vec![Object::Integer(0)], vec![Object::Integer(1)], vec![Object::Integer(0)], vec![Object::Integer(1)]]);
    }

    #[test]
    fn generate_print_pdf_without_text_contour_uses_fill_only_render_mode() {
        let opts = Options::default();
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("generation should succeed");

        let operations = first_card_operations(&out.pdf);

        assert!(operations.iter().all(|op| op.operator != "RG"));
        assert!(operations.iter().all(|op| op.operator != "w"));

        let tr = operations.iter().filter(|op| op.operator == "Tr").collect::<Vec<_>>();
        assert!(!tr.is_empty());
        assert!(tr.iter().all(|op| op.operands == vec![Object::Integer(0)]));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_background_blend_modes() {
        let opts = Options { text_background_blend_modes: vec![BlendMode::Multiply, BlendMode::Normal], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-backgrounds-blend-modes"));
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_contour_blend_modes() {
        let opts = Options { text_contour_blend_modes: vec![BlendMode::Multiply, BlendMode::Normal], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-contour-blend-modes"));
    }

    #[test]
    fn generate_print_pdf_with_text_background_blend_mode_sets_extgstate_bm() {
        let opts = Options {
            text_backgrounds: vec![parse_color_or_none("#FFFF00").unwrap()],
            text_background_blend_modes: vec![BlendMode::Multiply],
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("generation should succeed");

        let ext_gstates = first_card_ext_gstates(&out.pdf);
        let bm = ext_gstates.iter().find_map(|(_, gs)| {
            let gs = gs.as_dict().ok()?;
            gs.get(b"BM").and_then(Object::as_name_str).ok()
        });
        assert_eq!(bm, Some("Multiply"));
    }

    #[test]
    fn generate_print_pdf_with_text_contour_blend_mode_sets_extgstate_bm() {
        let opts = Options {
            text_contour_colors: vec![parse_color_or_none("#FF0000").unwrap()],
            text_contour_blend_modes: vec![BlendMode::Screen],
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("generation should succeed");

        let ext_gstates = first_card_ext_gstates(&out.pdf);
        let bm = ext_gstates.iter().find_map(|(_, gs)| {
            let gs = gs.as_dict().ok()?;
            gs.get(b"BM").and_then(Object::as_name_str).ok()
        });
        assert_eq!(bm, Some("Screen"));
    }

    #[test]
    fn generate_print_pdf_without_blend_modes_omits_extgstate_bm() {
        let opts = Options {
            text_backgrounds: vec![parse_color_or_none("#FFFF00").unwrap()],
            text_contour_colors: vec![parse_color_or_none("#FF0000").unwrap()],
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("generation should succeed");

        let ext_gstates = first_card_ext_gstates(&out.pdf);
        for (_, gs) in ext_gstates.iter() {
            let gs = gs.as_dict().expect("ExtGState entry should be a dict");
            assert!(!gs.has(b"BM"), "unexpected /BM in {:?}", gs);
        }
    }

    #[test]
    fn generate_print_pdf_rejects_too_many_words_for_text_blend_modes() {
        let opts = Options { text_blend_modes: vec![BlendMode::Multiply, BlendMode::Normal], ..three_word_options() };
        let err = generate_pdf(Some("1A 1 X\n"), BACKGROUND_PDF, None, &opts).unwrap_err();
        assert!(err.to_string().contains("--text-blend-modes"));
    }

    #[test]
    fn generate_print_pdf_with_text_blend_mode_sets_extgstate_bm() {
        let opts = Options {
            text_blend_modes: vec![BlendMode::Multiply],
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("generation should succeed");

        let ext_gstates = first_card_ext_gstates(&out.pdf);
        let bm = ext_gstates.iter().find_map(|(_, gs)| {
            let gs = gs.as_dict().ok()?;
            gs.get(b"BM").and_then(Object::as_name_str).ok()
        });
        assert_eq!(bm, Some("Multiply"));
    }

    #[test]
    fn generate_print_pdf_emits_per_word_char_spacing_as_tc() {
        // Two words, two distinct character-spacing values.
        let opts = Options {
            text_char_spacing_pt: vec![0.5, 1.25],
            ..Options::default()
        };
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &opts)
            .expect("generation should succeed");

        let operations = first_card_operations(&out.pdf);
        let tc = operations
            .iter()
            .filter(|op| op.operator == "Tc")
            .map(|op| op.operands.clone())
            .collect::<Vec<_>>();
        assert_eq!(tc, vec![vec![Object::Real(0.5)], vec![Object::Real(1.25)]]);
    }

    #[test]
    fn generate_print_pdf_centers_multibyte_text_by_char_count() {
        // A single multi-byte character ("é" is 2 UTF-8 bytes) has no gaps
        // between characters, so its centered x must not depend on the spacing
        // value. The previous byte-count logic added one spacing's worth of
        // width and shifted the glyph left.
        let td_x = |spacing: f32| -> f32 {
            let opts = Options {
                font_sizes: vec![9.0],
                text_y_mm: vec![10.0],
                text_char_spacing_pt: vec![spacing],
                ..Options::default()
            };
            let out = generate_pdf(Some("é\n"), BACKGROUND_PDF, None, &opts)
                .expect("generation should succeed");
            let operations = first_card_operations(&out.pdf);
            let td = operations.iter().find(|op| op.operator == "Td").expect("Td present");
            match &td.operands[0] {
                Object::Real(v) => *v,
                other => panic!("unexpected Td x operand: {other:?}"),
            }
        };
        assert_eq!(td_x(0.0), td_x(50.0));
    }

    #[test]
    fn generate_print_pdf_defaults_char_spacing_when_unset() {
        // Empty `text_char_spacing_pt` falls back to no extra tracking (0.0pt).
        let out = generate_pdf(Some("1A 1\n"), BACKGROUND_PDF, None, &Options::default())
            .expect("generation should succeed");

        // lopdf serializes 0.0 without a decimal point, so it decodes back as
        // an Integer — compare numeric values rather than the exact variant.
        let operations = first_card_operations(&out.pdf);
        let tc = operations
            .iter()
            .filter(|op| op.operator == "Tc")
            .map(|op| match op.operands[0] {
                Object::Real(v) => v,
                Object::Integer(v) => v as f32,
                ref other => panic!("unexpected Tc operand: {other:?}"),
            })
            .collect::<Vec<_>>();
        assert_eq!(tc, vec![0.0, 0.0]);
    }
}
