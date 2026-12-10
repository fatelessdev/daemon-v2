//! Mission Control's feature derivations: progress counts, the feature list
//! and the progress bar.
use super::*;

/// Droid's validator skills (`VALIDATION_SKILL_NAMES`).
pub const VALIDATION_SKILL_NAMES: [&str; 2] = ["scrutiny-validator", "user-testing-validator"];

pub fn is_validation_feature(skill_name: &str) -> bool {
    VALIDATION_SKILL_NAMES.contains(&skill_name)
}

/// `getMissionProgressCounts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProgressCounts {
    pub total: usize,
    pub completed: usize,
    pub cancelled: usize,
    /// Validators still to be injected for milestones that have none yet.
    pub estimated_validation: usize,
}

pub fn progress_counts(
    features: &[MissionFeature],
    settings: Option<&MissionModelSettings>,
) -> ProgressCounts {
    let skip = |flag: Option<bool>| flag.unwrap_or(false);
    let validators_per_milestone = usize::from(!skip(settings.and_then(|s| s.skip_scrutiny)))
        + usize::from(!skip(settings.and_then(|s| s.skip_user_testing)));
    let estimate = validators_per_milestone > 0;
    let mut milestones = HashSet::new();
    let mut validated = HashSet::new();
    let mut counts = ProgressCounts {
        total: features.len(),
        ..Default::default()
    };
    for feature in features {
        match feature.status {
            FeatureStatus::Completed => counts.completed += 1,
            FeatureStatus::Cancelled => counts.cancelled += 1,
            _ => {}
        }
        let Some(milestone) = feature.milestone.as_deref().filter(|_| estimate) else {
            continue;
        };
        milestones.insert(milestone);
        if is_validation_feature(&feature.skill_name) {
            validated.insert(milestone);
        }
    }
    if estimate {
        counts.estimated_validation =
            (milestones.len() - validated.len()) * validators_per_milestone;
    }
    counts
}

/// `buildFeatureDisplayList`: the Main view's feature box — completed and
/// cancelled first (the most recent), then in progress, then pending, with
/// the slots shared; returns the shown features and how many pending ones
/// are hidden.
pub fn feature_display_list(
    features: &[MissionFeature],
    max_visible: usize,
) -> (Vec<&MissionFeature>, usize) {
    let done: Vec<_> = features
        .iter()
        .filter(|f| {
            matches!(
                f.status,
                FeatureStatus::Completed | FeatureStatus::Cancelled
            )
        })
        .collect();
    let active: Vec<_> = features
        .iter()
        .filter(|f| f.status == FeatureStatus::InProgress)
        .collect();
    let pending: Vec<_> = features
        .iter()
        .filter(|f| f.status == FeatureStatus::Pending)
        .collect();
    if features.len() <= max_visible {
        return ([done, active, pending].concat(), 0);
    }
    let shared = max_visible.saturating_sub(active.len());
    let mut p = pending.len().min(shared.div_ceil(2));
    let mut c = done.len().min(shared - p);
    let unused = shared - p - c;
    c += (done.len() - c).min(unused);
    p += (pending.len() - p).min(shared - c - p);
    let mut hidden = pending.len() - p;
    if hidden > 0 && p >= 2 {
        p -= 1;
        hidden = pending.len() - p;
    }
    let shown_done = if c > 0 {
        &done[done.len() - c..]
    } else {
        &[][..]
    };
    let shown = [shown_done, &active[..], &pending[..p]].concat();
    (shown, hidden)
}

/// `allocateProgressBarSegments`: how a bar of `width` cells splits into
/// filled (completed), pending and estimate (still-to-come validators).
pub fn progress_bar_segments(
    completed: usize,
    pending: usize,
    estimated: usize,
    width: usize,
) -> (usize, usize, usize) {
    let counts = [completed, pending, estimated];
    let total: usize = counts.iter().sum();
    if width == 0 {
        return (0, 0, 0);
    }
    if total == 0 {
        return (0, 0, width);
    }
    let nonzero = counts.iter().filter(|c| **c > 0).count();
    let base: Vec<usize> = counts
        .iter()
        .map(|c| usize::from(width >= nonzero && *c > 0))
        .collect();
    let distributable = width.saturating_sub(base.iter().sum());
    let raw: Vec<f64> = counts
        .iter()
        .map(|c| {
            if *c > 0 {
                *c as f64 / total as f64 * distributable as f64
            } else {
                0.0
            }
        })
        .collect();
    let mut extra: Vec<usize> = raw.iter().map(|w| w.floor() as usize).collect();
    let leftover = distributable - extra.iter().sum::<usize>();
    let mut ranked: Vec<(usize, f64, usize)> = raw
        .iter()
        .enumerate()
        .filter(|(i, _)| counts[*i] > 0)
        .map(|(i, w)| (i, w - w.floor(), counts[i]))
        .collect();
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.2.cmp(&a.2))
            .then(a.0.cmp(&b.0))
    });
    for i in 0..leftover {
        if ranked.is_empty() {
            break;
        }
        extra[ranked[i % ranked.len()].0] += 1;
    }
    (base[0] + extra[0], base[1] + extra[1], base[2] + extra[2])
}
