//! Where a spec's comment cards sit in the margin beside it, as the Factory
//! desktop app's reviewer decides (`Qco`'s `he`, `Dpl`, R:435630, R:435493). No
//! drawing here: [`super::spec_review_view`] draws them.
//!
//! Tops are from the top of the spec's visible area, so a card whose text has
//! scrolled up sits above it and is clipped. Factory measures from the top of
//! its scrolled content instead; the preview here only lays out what it shows.
use std::collections::HashMap;

/// `epl`: the rail's width.
pub const WIDTH: f32 = 200.0;
/// `KFe`: from the rail to the panel's edge.
pub const EDGE: f32 = 24.0;
/// `tpl`: from the spec to the rail.
pub const GAP: f32 = 12.0;
/// `npl`: how far above the selection its bar floats.
pub const BAR_ABOVE: f32 = 40.0;
/// `Z9e`: the draft's place among the cards. Comments count from 1.
pub const DRAFT: u64 = 0;
/// Where the draft waits while the text it's about has scrolled away, so what's
/// being typed stays on screen.
pub const DRAFT_PINNED_TOP: f32 = 8.0;

/// `ipl`: between stacked cards.
const CARD_GAP: f32 = 8.0;
/// `jco`: a card's height before it has been measured.
const CARD_HEIGHT: f32 = 72.0;
/// `nQn`: the room kept under the spec.
const ROOM_BELOW: f32 = 120.0;

fn height(id: u64, heights: &HashMap<u64, f32>) -> f32 {
    heights.get(&id).copied().unwrap_or(CARD_HEIGHT)
}

/// `Dpl`: each card beside its text, top to bottom, pushed down clear of the
/// card above.
pub fn stack(natural: &[(u64, f32)], heights: &HashMap<u64, f32>) -> Vec<(u64, f32)> {
    let mut sorted = natural.to_vec();
    sorted.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut placed = Vec::with_capacity(sorted.len());
    let mut clear_from = f32::MIN;
    for (id, top) in sorted {
        let top = top.max(clear_from);
        placed.push((id, top));
        clear_from = top + height(id, heights) + CARD_GAP;
    }
    placed
}

/// `$railBottom`: the room under the spec that lets the lowest card be reached.
/// All the cards stacked is the most they can run past the end of the spec.
pub fn room_below(cards: &[u64], heights: &HashMap<u64, f32>) -> f32 {
    if cards.is_empty() {
        return 0.0;
    }
    let stacked: f32 = cards.iter().map(|id| height(*id, heights) + CARD_GAP).sum();
    stacked.max(ROOM_BELOW)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_sit_beside_their_text_in_order() {
        let placed = stack(&[(2, 300.0), (1, 10.0)], &HashMap::new());
        assert_eq!(placed, vec![(1, 10.0), (2, 300.0)]);
    }

    #[test]
    fn a_card_is_pushed_clear_of_the_one_above() {
        let heights = HashMap::from([(1, 50.0)]);
        // Measured height, then the default for the one not measured yet.
        let placed = stack(&[(1, 10.0), (2, 20.0), (3, 30.0)], &heights);
        assert_eq!(placed, vec![(1, 10.0), (2, 68.0), (3, 148.0)]);
    }

    #[test]
    fn a_card_whose_text_has_scrolled_up_stays_above_the_view() {
        assert_eq!(stack(&[(1, -40.0)], &HashMap::new()), vec![(1, -40.0)]);
    }

    #[test]
    fn the_room_below_fits_every_card() {
        assert_eq!(room_below(&[], &HashMap::new()), 0.0);
        assert_eq!(room_below(&[1], &HashMap::new()), 120.0);
        let heights = HashMap::from([(1, 100.0), (2, 100.0)]);
        assert_eq!(room_below(&[1, 2], &heights), 216.0);
    }
}
