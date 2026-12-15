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
