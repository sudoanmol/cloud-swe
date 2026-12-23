interface Grammar {
  extensions: string[];
  // Whole file names.
  names?: string[];
  load: () => Promise<{ default: unknown[] }>;
}

// Every grammar in the app, and the files each is picked for. The rest of Shiki's list is left out of the bundle.
const grammars: Record<string, Grammar> = {
  astro: { extensions: ['astro'], load: () => import('@shikijs/langs/astro') },
  bat: { extensions: ['bat', 'cmd'], load: () => import('@shikijs/langs/bat') },
  c: { extensions: ['c', 'h'], load: () => import('@shikijs/langs/c') },
  cpp: { extensions: ['cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx'], load: () => import('@shikijs/langs/cpp') },
  csharp: { extensions: ['cs'], load: () => import('@shikijs/langs/csharp') },
  css: { extensions: ['css'], load: () => import('@shikijs/langs/css') },
  dart: { extensions: ['dart'], load: () => import('@shikijs/langs/dart') },
  diff: { extensions: ['diff', 'patch'], load: () => import('@shikijs/langs/diff') },
  dockerfile: { extensions: [], names: ['containerfile'], load: () => import('@shikijs/langs/dockerfile') },
  elixir: { extensions: ['ex', 'exs'], load: () => import('@shikijs/langs/elixir') },
  go: { extensions: ['go'], load: () => import('@shikijs/langs/go') },
  graphql: { extensions: ['graphql', 'gql'], load: () => import('@shikijs/langs/graphql') },
  haskell: { extensions: ['hs'], load: () => import('@shikijs/langs/haskell') },
  hcl: { extensions: ['hcl'], load: () => import('@shikijs/langs/hcl') },
  html: { extensions: ['html', 'htm'], load: () => import('@shikijs/langs/html') },
  ini: {
    extensions: ['ini', 'cfg', 'conf', 'properties'],
    names: ['.editorconfig', '.env'],
    load: () => import('@shikijs/langs/ini'),
  },
  java: { extensions: ['java'], load: () => import('@shikijs/langs/java') },
  javascript: { extensions: ['js', 'mjs', 'cjs'], load: () => import('@shikijs/langs/javascript') },
  json: { extensions: ['json', 'webmanifest'], load: () => import('@shikijs/langs/json') },
  jsonc: { extensions: ['jsonc', 'json5'], load: () => import('@shikijs/langs/jsonc') },
  jsx: { extensions: ['jsx'], load: () => import('@shikijs/langs/jsx') },
  kotlin: { extensions: ['kt', 'kts'], load: () => import('@shikijs/langs/kotlin') },
  less: { extensions: ['less'], load: () => import('@shikijs/langs/less') },
  lua: { extensions: ['lua'], load: () => import('@shikijs/langs/lua') },
  make: { extensions: ['mk', 'mak'], names: ['makefile', 'gnumakefile'], load: () => import('@shikijs/langs/make') },
  markdown: { extensions: ['md', 'markdown', 'mdx'], load: () => import('@shikijs/langs/markdown') },
  nix: { extensions: ['nix'], load: () => import('@shikijs/langs/nix') },
  'objective-c': { extensions: ['m', 'mm'], load: () => import('@shikijs/langs/objective-c') },
  php: { extensions: ['php'], load: () => import('@shikijs/langs/php') },
  powershell: { extensions: ['ps1', 'psm1'], load: () => import('@shikijs/langs/powershell') },
  prisma: { extensions: ['prisma'], load: () => import('@shikijs/langs/prisma') },
  proto: { extensions: ['proto'], load: () => import('@shikijs/langs/proto') },
  python: { extensions: ['py', 'pyi'], load: () => import('@shikijs/langs/python') },
  r: { extensions: ['r'], load: () => import('@shikijs/langs/r') },
  ruby: {
    extensions: ['rb', 'gemspec', 'rake'],
    names: ['gemfile', 'rakefile', 'podfile'],
    load: () => import('@shikijs/langs/ruby'),
  },
  rust: { extensions: ['rs'], load: () => import('@shikijs/langs/rust') },
  scala: { extensions: ['scala', 'sc'], load: () => import('@shikijs/langs/scala') },
  scss: { extensions: ['scss', 'sass'], load: () => import('@shikijs/langs/scss') },
  shellscript: {
    extensions: ['sh', 'bash', 'zsh', 'fish'],
    names: ['.bashrc', '.zshrc', '.profile'],
    load: () => import('@shikijs/langs/shellscript'),
  },
  sql: { extensions: ['sql'], load: () => import('@shikijs/langs/sql') },
  svelte: { extensions: ['svelte'], load: () => import('@shikijs/langs/svelte') },
  swift: { extensions: ['swift'], load: () => import('@shikijs/langs/swift') },
  terraform: { extensions: ['tf', 'tfvars'], load: () => import('@shikijs/langs/terraform') },
  toml: { extensions: ['toml'], load: () => import('@shikijs/langs/toml') },
  tsx: { extensions: ['tsx'], load: () => import('@shikijs/langs/tsx') },
  typescript: { extensions: ['ts', 'mts', 'cts'], load: () => import('@shikijs/langs/typescript') },
  vue: { extensions: ['vue'], load: () => import('@shikijs/langs/vue') },
  xml: { extensions: ['xml', 'svg', 'plist', 'xib', 'storyboard'], load: () => import('@shikijs/langs/xml') },
  yaml: { extensions: ['yaml', 'yml'], load: () => import('@shikijs/langs/yaml') },
  zig: { extensions: ['zig'], load: () => import('@shikijs/langs/zig') },
};

// What the library imports as `shiki/langs` (`build.ts`).
export const bundledLanguages = Object.fromEntries(Object.entries(grammars).map(([id, { load }]) => [id, load]));

// The grammar for a path such as `server/src/index.ts`, or `text`.
export function languageOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();

  if (name.startsWith('dockerfile')) return 'dockerfile';
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1) : '';

  for (const [id, { extensions, names }] of Object.entries(grammars))
    if (extensions.includes(extension) || names?.includes(name)) return id;

  return 'text';
}
