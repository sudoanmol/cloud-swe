import { Buffer } from 'node:buffer';

import { PageParams, ShownPage } from '@cloud-swe/protocol/pages';
import { z } from 'zod';

import { callKey } from '../harness/entries.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { Attachments } from '../images/attachments.ts';
import { parse, refusal } from '../lib/errors.ts';
import type { Routes } from '../lib/http.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { text } from '../lib/tool-result.ts';
import type { Services } from '../services.ts';
import { readWhole } from './files/read.ts';
import start from './page.start.html' with { type: 'text' };

const MAX_BYTES = 2 * 1024 * 1024;

/** The one other place a page may load from: it has every npm package. */
const LIBRARIES = 'https://cdn.jsdelivr.net';

/**
 * A page is an agent's work, and the agent may have read anything. So it runs in an origin of its own, without the app's
 * cookies and storage, and reaches neither the API nor any machine the person's browser can. A link opens when the person
 * clicks it. The policy comes with the page, so it holds without the app's frame too.
 */
const POLICY = [
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox',
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' ${LIBRARIES}`,
  `style-src 'unsafe-inline' ${LIBRARIES}`,
  `font-src data: ${LIBRARIES}`,
  'img-src data: blob:',
  'media-src data: blob:',
  "frame-ancestors 'self'",
].join('; ');

const DESCRIPTION = `Show the user an HTML page inside the chat, where this call stands. Use it when something is clearer seen or tried than read: a chart of numbers you found, a mockup, two designs side by side, a diagram, a small interactive tool. Not for what a few sentences or a short table say as well, and not for the app you are building, which the user opens by itself.

- Give the page as \`html\`, or as the \`path\` of one file in the sandbox when it is long, made by a script, or something you will change again. To show a changed page, call this again.
- One file holds everything: write styles and scripts inline, and images as \`data:\` URIs. Scripts, styles and fonts can also come from \`${LIBRARIES}/npm/…\`. Every other request is blocked, and so are storage and forms.
- It is about 720px wide, or 360px on a phone, and as high as its content. Don't size anything by the height of the window.
- It follows the user's light or dark theme through these CSS variables, which are already set: \`--background\`, \`--surface\`, \`--line\`, \`--text\`, \`--muted\`, \`--blue\`, \`--green\`, \`--orange\`, \`--red\`, \`--purple\`. Font, text colour, background and padding are set too. Use the variables instead of colours of your own, unless the design is the point.
- The title stands above the page, so don't repeat it inside. The user sees the page, so don't describe it afterwards: say what follows from it.`;

const parameters = z
  .object({
    title: z.string().trim().min(1).max(80).describe('What the page shows, in a few words'),
    html: z.string().optional().describe('The page, or only what goes into its body'),
    path: z.string().optional().describe('The HTML file to show instead (relative or absolute)'),
  })
  .refine(({ html, path }) => (html === undefined) !== (path === undefined), 'Give either `html` or `path`');

export const showHtmlTool = (host: ToolHost) =>
  defineTool({
    name: 'show_html',
    description: DESCRIPTION,
    parameters,
    // The ID derives from the call's, so a replay finds the page instead of storing another.
    replay: 'safe',
    async execute({ html, path }, { ref, signal }) {
      const page = path === undefined ? Buffer.from(html ?? '') : (await readWhole(host, path, signal)).bytes;

      if (page.length > MAX_BYTES) return text('The page is over 2 MiB. Make it smaller, its images first.', true);
      if (page.toString().trim() === '') return text('The page is empty', true);
      const pageId = deterministicUuid(`page:${callKey(ref)}`);
      await new Attachments(host.store.db, host.env.DATA_DIR, host.store.requireSession().id).addPage(pageId, page);

      return { output: 'The user sees the page.', details: ShownPage.parse({ pageId }) };
    },
  });

export const pageRoutes = ({ db, env }: Services): Routes => ({
  '/v1/sessions/:sessionId/pages/:pageId': {
    async GET({ params }) {
      const { sessionId, pageId } = parse(PageParams, params);
      const path = new Attachments(db, env.DATA_DIR, sessionId).page(pageId);
      const file = path === undefined ? undefined : Bun.file(path);
      if (!file || !(await file.exists())) throw refusal('not_found');

      // What the page itself has of a document's start is merged into this one by the browser.
      return new Response(start + (await file.text()), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': POLICY,
          'Cache-Control': 'private, max-age=86400',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    },
  },
});
