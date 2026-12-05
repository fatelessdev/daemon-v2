// Fixed content height for the plugin action and marketplace flow screens,
// so the overlay does not jump between steps. The list tabs size themselves
// with the shared filterable-menu height instead.
export const PLUGIN_CONTENT_HEIGHT = 12;

// Rows the container frame + tab bar consume around each tab body (margin +
// border, title, tab-bar header row and the gaps around it, help line).
// Subtracted from the pane height budget to size the content box each tab
// renders into.
export const PLUGIN_TABS_OUTER_CHROME_ROWS = 8;

// The frame's two border rows and one body row. A shorter pane gets nothing:
// the frame alone would put the search input or body on its bottom border.
export const PLUGIN_TABS_MIN_PANE_ROWS = 3;

// The Available and Installed tabs' search input and its bottom margin, which
// sit inside the content box above the list.
export const PLUGIN_SEARCH_ROWS = 2;

// Rows a marketplace action menu's MenuContainer frame takes inside the
// PluginTabs frame.
export const MENU_STEP_FRAME_ROWS = 5;
