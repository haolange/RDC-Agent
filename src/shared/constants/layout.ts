export const LEFT_SIDEBAR_DEFAULT_WIDTH = 256;
export const LEFT_SIDEBAR_MIN_WIDTH = 220;
export const LEFT_SIDEBAR_COLLAPSED_WIDTH = 0;

/** The inspector reads at the proportions of Claude's session sidebar: about a quarter of a default window. */
export const RIGHT_PANEL_DEFAULT_WIDTH = 352;
/** The default before the inspector widened; a stored width still exactly at it follows the current default. */
export const RETIRED_RIGHT_PANEL_DEFAULT_WIDTH = 312;
export const RIGHT_PANEL_MIN_WIDTH = 280;
export const RIGHT_PANEL_COLLAPSED_WIDTH = 0;

/** Docked left sidebar and right rail share one drag ceiling. */
export const SIDEBAR_MAX_WIDTH = 520;

/** The rail remains docked through compact desktop widths; the drawer is for genuinely narrow workspaces. */
export const RIGHT_RAIL_DRAWER_BREAKPOINT = 920;

export const APP_MIN_MAIN_WIDTH = 480;
export const APP_RESIZE_HANDLE_WIDTH = 8;

export const APP_DEFAULT_WINDOW_WIDTH = 1400;
export const APP_DEFAULT_WINDOW_HEIGHT = 900;
export const APP_MIN_WINDOW_HEIGHT = 640;

/**
 * Window floor: left rail at its layout min + composer main column + one resize handle.
 * Right rail may auto-collapse / enter drawer before this floor is reached.
 */
export const APP_MIN_WINDOW_WIDTH = LEFT_SIDEBAR_MIN_WIDTH + APP_MIN_MAIN_WIDTH + APP_RESIZE_HANDLE_WIDTH;

/** Minimum width when both sidebars remain expanded at their layout mins. */
export const APP_FULL_CHROME_MIN_WIDTH =
  APP_MIN_MAIN_WIDTH + LEFT_SIDEBAR_MIN_WIDTH + RIGHT_PANEL_MIN_WIDTH + APP_RESIZE_HANDLE_WIDTH * 2;

/** Single product max for page-shell / Local / composer / transcript outer rail. */
export const WORKBENCH_CHAT_RAIL_MAX_WIDTH = 'min(990px, 77%)';

export const TERMINAL_DEFAULT_HEIGHT = 328;
export const TERMINAL_MIN_HEIGHT = 180;
export const TERMINAL_MAX_HEIGHT = 720;
