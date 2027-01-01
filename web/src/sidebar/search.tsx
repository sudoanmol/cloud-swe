import { Autocomplete } from '@base-ui/react/autocomplete';
import { Dialog } from '@base-ui/react/dialog';
import type { SearchSessionsResponse } from '@cloud-swe/protocol/search';
import * as stylex from '@stylexjs/stylex';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';

import { api } from '../data/api.ts';
import { repoName } from '../data/repo-name.ts';
import { sessionsQuery } from '../live/sessions.ts';
import { color, radius, screen } from '../tokens.stylex.ts';
import { popup } from '../ui/popup.ts';
import { ago, useNow } from '../ui/time.ts';
import { StatusText } from './chat-row.tsx';

type Result = SearchSessionsResponse['results'][number];

/** Between the last key and the question to the server. */
const PAUSE_MS = 120;
const RECENT = 8;
const LONGEST_QUERY = 200;

// It opens from the keyboard many times a day, so nothing moves.
const styles = stylex.create({
  shade: { position: 'fixed', zIndex: 2, inset: 0, backgroundColor: 'rgba(0, 0, 0, 0.32)' },
  box: {
    position: 'fixed',
    zIndex: 2,
    top: { default: 'min(18vh, 160px)', [screen.phone]: 0 },
    left: '50%',
    display: 'flex',
    flexDirection: 'column',
    width: { default: 600, [screen.phone]: '100vw' },
    height: { default: 'auto', [screen.phone]: 'var(--screen)' },
    maxHeight: { default: 480, [screen.phone]: 'none' },
    paddingTop: { default: 0, [screen.phone]: 'env(safe-area-inset-top)' },
    overflow: 'hidden',
    backgroundColor: { default: color.raised, [screen.phone]: color.ground },
    borderColor: color.lineStrong,
    borderRadius: { default: radius.huge, [screen.phone]: 0 },
    borderStyle: 'solid',
    borderWidth: { default: 1, [screen.phone]: 0 },
    boxShadow: `0 24px 64px -16px ${color.shadow}, 0 2px 6px ${color.shadow}`,
    color: color.ink,
    outline: 'none',
    transform: 'translateX(-50%)',
  },
  head: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 11,
    height: 52,
    paddingInline: 18,
    borderBottomColor: color.line,
    borderBottomStyle: 'solid',
    borderBottomWidth: 1,
    color: color.inkFaint,
  },
  input: {
    flexGrow: 1,
    minWidth: 0,
    height: '100%',
    color: color.ink,
    fontSize: 15,
    outline: 'none',
    '::placeholder': { color: color.inkFaint, opacity: 1 },
  },
  cancel: { display: { default: 'none', [screen.phone]: 'block' }, color: color.inkMuted, fontSize: 15 },
  item: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    paddingBlock: 9,
    paddingInline: 12,
    backgroundColor: { default: 'transparent', ':is([data-highlighted])': color.active },
    borderRadius: radius.medium,
    cursor: 'default',
    outline: 'none',
    userSelect: 'none',
  },
  first: { display: 'flex', alignItems: 'baseline', gap: 12 },
  title: { fontSize: 14, fontWeight: 500, lineHeight: '20px' },
  second: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    color: color.inkFaint,
    fontSize: 12,
    lineHeight: '17px',
    whiteSpace: 'nowrap',
  },
});

function usePaused(text: string) {
  const [paused, setPaused] = useState(text);

  useEffect(() => {
    const timer = setTimeout(() => setPaused(text), PAUSE_MS);

    return () => clearTimeout(timer);
  }, [text]);

  return paused;
}

function useResults(query: string): { results: readonly Result[]; isAnswered: boolean } {
  const { data: held } = useQuery(sessionsQuery);

  const { data: found } = useQuery({
    queryKey: ['search', query],
    queryFn: () => api<SearchSessionsResponse>('GET', `/sessions/search?${new URLSearchParams({ query }).toString()}`),
    enabled: query !== '',
    placeholderData: keepPreviousData,
    staleTime: 0,
  });

  if (query !== '') return { results: found?.results ?? [], isAnswered: found !== undefined };
  const recent = held?.sessions.slice(0, RECENT) ?? [];

  return { results: recent.map((session) => ({ session, match: { field: 'title' } })), isAnswered: true };
}

/** Finds a chat by its title, its repository or what was said in it, settled ones too. */
export default function SearchDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [text, setText] = useState('');
  const query = usePaused(text.trim());
  const { results, isAnswered } = useResults(query);
  const now = useNow();
  const navigate = useNavigate();

  const close = () => {
    setText('');
    onClose();
  };

  return (
    <Dialog.Root open={isOpen} onOpenChange={(isNowOpen) => !isNowOpen && close()}>
      <Dialog.Portal>
        <Dialog.Backdrop {...stylex.props(styles.shade)} />
        <Dialog.Popup aria-label="Search" {...stylex.props(styles.box)}>
          <Autocomplete.Root
            inline
            open
            items={results}
            filter={null}
            autoHighlight="always"
            keepHighlight
            itemToStringValue={({ session }: Result) => session.title ?? ''}
            value={text}
            onValueChange={(value, { reason }) => {
              if (reason !== 'item-press') setText(value);
            }}
          >
            <div {...stylex.props(styles.head)}>
              <Search size={17} aria-hidden />
              <Autocomplete.Input
                aria-label="Search chats"
                placeholder="Search chats"
                maxLength={LONGEST_QUERY}
                {...stylex.props(styles.input)}
              />
              <Dialog.Close {...stylex.props(styles.cancel)}>Cancel</Dialog.Close>
            </div>
            {isAnswered && (
              <Autocomplete.Empty>
                <div {...stylex.props(popup.nothing)}>{query === '' ? 'No chats yet.' : 'No chats found.'}</div>
              </Autocomplete.Empty>
            )}
            <Autocomplete.List {...stylex.props(popup.list)}>
              {({ session, match }: Result) => (
                <Autocomplete.Item
                  key={session.id}
                  value={{ session, match }}
                  onClick={() => {
                    close();
                    void navigate({ to: '/chats/$id', params: { id: session.id } });
                  }}
                  {...stylex.props(styles.item)}
                >
                  <span {...stylex.props(styles.first)}>
                    <span {...stylex.props(popup.text, styles.title)}>{session.title ?? 'New chat'}</span>
                    <span {...stylex.props(popup.hint)}>{ago(session.updatedAt, now)}</span>
                  </span>
                  <span {...stylex.props(styles.second)}>
                    <StatusText chat={session} />
                    {session.baseRepo && <span>{repoName(session.baseRepo.url)}</span>}
                    {match.field === 'preview' && <span {...stylex.props(popup.text)}>{match.snippet}</span>}
                  </span>
                </Autocomplete.Item>
              )}
            </Autocomplete.List>
          </Autocomplete.Root>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
