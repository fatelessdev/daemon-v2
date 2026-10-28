//! Lagoon: the theme pack whose new-chat scene is the ASCII lagoon
//! (`zeron-scene`). Day is the sunlit shallows, Night the deep water.

use super::{ANSI_DARK, ANSI_LIGHT, Seeds, source, variant};
use crate::{Appearance, SurfaceTreatment, ThemeVariant};

pub(super) fn lagoon_day() -> ThemeVariant {
    variant(Seeds {
        id: "lagoon-day",
        family_id: "lagoon",
        name: "Lagoon Day",
        appearance: Appearance::Light,
        treatment: SurfaceTreatment::Frosted,
        background: "#f2fbfa",
        shell: "#e3f5f4",
        raised: "#d8efee",
        card: "#f7fdfc",
        text: "#06303f",
        muted: "#3d6773",
        faint: "#6b929c",
        accent: "#0b7f90",
        danger: "#c8324b",
        warning: "#9a5806",
        success: "#0f7552",
        terminal_background: "#f2fbfa",
        ansi: ANSI_LIGHT,
        syntax: [
            "#5f8791", "#0b7f90", "#0f7552", "#9a5806", "#7a4bc4", "#1769b0", "#c2335f", "#06303f",
            "#46636b", "#c2335f", "#0e7490", "#b91c1c",
        ],
        source: source(
            "lagoon-day",
            "native",
            "https://github.com/zeronsh/zeron",
            "daemon",
            "MIT",
        ),
    })
}

pub(super) fn lagoon_night() -> ThemeVariant {
    variant(Seeds {
        id: "lagoon-night",
        family_id: "lagoon",
        name: "Lagoon Night",
        appearance: Appearance::Dark,
        treatment: SurfaceTreatment::Frosted,
        background: "#04222c",
        shell: "#062a35",
        raised: "#0d3a47",
        card: "#05252f",
        text: "#dff6f4",
        muted: "#96bec4",
        faint: "#6f979e",
        accent: "#3fcfd2",
        danger: "#ff6b81",
        warning: "#ffc857",
        success: "#4fd6a0",
        terminal_background: "#031c24",
        ansi: ANSI_DARK,
        syntax: [
            "#7fa3aa", "#3fcfd2", "#4fd6a0", "#ffc857", "#c4a7ff", "#7cc4ff", "#ff8fb1", "#dff6f4",
            "#96bec4", "#ff8fb1", "#6ee7e9", "#ff6b81",
        ],
        source: source(
            "lagoon-night",
            "native",
            "https://github.com/zeronsh/zeron",
            "daemon",
            "MIT",
        ),
    })
}
