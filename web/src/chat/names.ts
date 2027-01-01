/** The name of a repository by its address, without whose it is. */
export const repoName = (url: string) => url.replace(/\.git$/, '').replace(/^.*\//, '');
