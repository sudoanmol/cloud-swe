/** The name of a repository by its address, without its owner, who is nearly always the same. Pickers show both. */
export const repoName = (url: string) => url.replace(/\.git$/, '').replace(/^.*\//, '');
