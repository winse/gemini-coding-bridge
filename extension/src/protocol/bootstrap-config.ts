export interface RoundOneBootstrapOptions {
  includeTree?: boolean;
  includeGitStatus?: boolean;
  includeProjectInstructions?: boolean;
  includeGlobalLessons?: boolean;
  includeLessonDisciplineRule?: boolean;
  includeMcpTools?: boolean;
}

let activeBootstrapOptions: RoundOneBootstrapOptions = {
  includeTree: true,
  includeGitStatus: true,
  includeProjectInstructions: true,
  includeGlobalLessons: true,
  includeLessonDisciplineRule: true,
  includeMcpTools: true,
};

/**
 * Global runtime toggle for general CDP browser vision & control (`browser_*` tools).
 * Defaults to `false` so arbitrary browser tabs are never exposed unless explicitly enabled by the user.
 * Does NOT affect Google Flow's domain-scoped automation.
 */
let activeBrowserControlEnabled = false;

export function setActiveRoundOneBootstrapOptions(opts: RoundOneBootstrapOptions): void {
  activeBootstrapOptions = {
    includeTree: opts.includeTree !== false,
    includeGitStatus: opts.includeGitStatus !== false,
    includeProjectInstructions: opts.includeProjectInstructions !== false,
    includeGlobalLessons: opts.includeGlobalLessons !== false,
    includeLessonDisciplineRule: opts.includeLessonDisciplineRule !== false,
    includeMcpTools: opts.includeMcpTools !== false,
  };
}

export function getActiveRoundOneBootstrapOptions(): RoundOneBootstrapOptions {
  return { ...activeBootstrapOptions };
}

export function setActiveBrowserControlEnabled(enabled: boolean): void {
  activeBrowserControlEnabled = enabled === true;
}

export function isActiveBrowserControlEnabled(): boolean {
  return activeBrowserControlEnabled;
}
