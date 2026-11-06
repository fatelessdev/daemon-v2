//! Standing highlights on rendered markdown: passages a reader has marked and
//! that stay washed after the selection is gone, like a spec's commented text
//! (`specComment`, R:435095). A surface names its marks by the selection's own
//! element keys and byte ranges; `render.rs` paints them under the text.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;

use gpui::Hsla;

/// One element's marked range.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mark {
    pub key: String,
    pub range: Range<usize>,
}

/// How a surface's marks look.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Style {
    pub wash: Hsla,
    pub line: Hsla,
}

thread_local! {
    static SURFACES: RefCell<HashMap<String, (Vec<Mark>, Style)>> = RefCell::new(HashMap::new());
}

/// What `scope`, the prefix of a surface's element keys, shows.
pub fn set(scope: &str, marks: Vec<Mark>, style: Style) {
    SURFACES.with(|surfaces| {
        surfaces.borrow_mut().insert(scope.to_owned(), (marks, style));
    });
}

pub fn clear(scope: &str) {
    SURFACES.with(|surfaces| {
        surfaces.borrow_mut().remove(scope);
    });
}

/// The ranges marked in the element `key`, and how they look.
pub(crate) fn on(key: &str) -> Option<(Vec<Range<usize>>, Style)> {
    SURFACES.with(|surfaces| {
        let surfaces = surfaces.borrow();
        let (marks, style) = surfaces.iter().find(|(scope, _)| key.starts_with(scope.as_str()))?.1;
        let ranges: Vec<_> = marks.iter().filter(|mark| mark.key == key).map(|mark| mark.range.clone()).collect();
        (!ranges.is_empty()).then_some((ranges, *style))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn style() -> Style {
        Style { wash: gpui::transparent_black(), line: gpui::transparent_black() }
    }

    #[test]
    fn marks_belong_to_their_element_and_surface() {
        let mark = |key: &str, range| Mark { key: key.to_owned(), range };
        set("md-preview-1|", vec![mark("md-preview-1|0:0", 2..5), mark("md-preview-1|0:0", 8..9), mark("md-preview-1|1:0", 0..1)], style());
        assert_eq!(on("md-preview-1|0:0").map(|(ranges, _)| ranges), Some(vec![2..5, 8..9]));
        assert!(on("md-preview-1|2:0").is_none());
        assert!(on("md-preview-2|0:0").is_none());
        clear("md-preview-1|");
        assert!(on("md-preview-1|0:0").is_none());
    }
}
