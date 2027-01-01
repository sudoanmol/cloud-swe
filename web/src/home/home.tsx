import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { useEffect } from 'react';

import {
  effortChoice,
  effortsOf,
  keyIsMissing,
  modelChoice,
  type ModelRef,
  nearestEffort,
  pickModel,
} from '../composer/choices.ts';
import { useChosenEnvironment, useChosenRepo } from '../composer/chosen-places.ts';
import { Composer } from '../composer/composer.tsx';
import { type Draft, NEW, readDraft } from '../composer/draft.ts';
import { KeyNotice } from '../composer/key-notice.tsx';
import { EffortPicker, ModelPicker } from '../composer/model-pickers.tsx';
import { Places } from '../composer/places.tsx';
import { type Setting, startChat } from '../composer/send.ts';
import { githubAppQuery, modelsQuery } from '../data/queries.ts';
import { useRemembered } from '../data/remembered.ts';
import { isReady, wasSetUp } from '../setup/setup-state.ts';
import { font, pixelSize, screen } from '../tokens.stylex.ts';
import { buttonLook } from '../ui/button-look.ts';
import { Agent, Clouds } from '../ui/clouds.tsx';

const LOW = '@media (max-height: 640px)';

const styles = stylex.create({
  page: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    overflowX: 'hidden',
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    isolation: 'isolate',
  },
  clouds: { position: 'absolute', zIndex: -1, inset: 0 },
  back: {
    position: 'absolute',
    top: 'calc(8px + env(safe-area-inset-top))',
    left: 6,
    display: { default: 'none', [screen.phone]: 'inline-flex' },
  },
  // From the top down on a computer. On a phone the words are in the middle, and the field is near the thumb.
  column: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    flexGrow: 1,
    width: '100%',
    maxWidth: 768,
    marginInline: 'auto',
    paddingBlock: {
      default: 'min(23vh, 208px) 40px',
      [LOW]: '56px 24px',
      [screen.phone]: 'calc(56px + env(safe-area-inset-top)) calc(12px + var(--below))',
    },
    paddingInline: { default: 24, [screen.phone]: 12 },
  },
  greeting: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: { default: 0, [screen.phone]: 1 },
  },
  title: {
    marginBlock: '14px 26px',
    fontFamily: font.pixel,
    fontSize: { default: pixelSize.large, [screen.phone]: pixelSize.whole },
    fontWeight: 400,
    lineHeight: { default: '40px', [screen.phone]: '32px' },
    textAlign: 'center',
    textWrap: 'balance',
  },
  write: { width: '100%' },
});

/** Whether everything a chat needs is there. When something is missing, it leads to the setup. */
function useReady() {
  const [isSetUp] = useRemembered(wasSetUp);
  const app = useQuery({ ...githubAppQuery, enabled: !isSetUp, meta: { isShown: true } });
  const providers = useQuery(modelsQuery);
  const navigate = useNavigate();
  const ready = isSetUp || isReady(app.isError ? null : app.data, providers.isError ? null : providers.data);

  useEffect(() => {
    if (ready === false) void navigate({ to: '/setup', replace: true });
    if (ready === true) wasSetUp.write(true);
  }, [ready, navigate]);

  return ready === true;
}

function NewChat() {
  const [model, setModel] = useRemembered(modelChoice);
  const [effort, setEffort] = useRemembered(effortChoice);
  const { data: providers } = useQuery(modelsQuery);
  const picked = pickModel(providers, model);
  const usable = picked?.efforts ? nearestEffort(effort, picked.efforts) : effort;
  const repo = useChosenRepo();
  const environment = useChosenEnvironment();
  const navigate = useNavigate();

  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate, isPending } = useMutation({
    mutationFn: ({ draft, setting }: { draft: Draft; setting: Setting }) => startChat(draft, setting),
    onSuccess: (id) => navigate({ to: '/chats/$id', params: { id } }),
  });

  const start = () =>
    mutate({
      // As it is now: what is written from here on is for the next message.
      draft: readDraft(NEW),
      setting: {
        ...(repo && { repo: { url: repo.url, ...(repo.branch !== repo.usual && { branch: repo.branch }) } }),
        ...(environment && { environment }),
        ...(picked && { model: { provider: picked.provider, id: picked.id, effort: usable } }),
      },
    });

  // The two are remembered as a pair that works, for when the lists aren't there to say so.
  const pick = (next: ModelRef) => {
    const efforts = effortsOf(providers, next);
    setModel(next);
    if (efforts) setEffort(nearestEffort(effort, efforts));
  };

  return (
    <div {...stylex.props(styles.write)}>
      <KeyNotice model={picked} />
      <Composer
        chat={NEW}
        placeholder="Describe a task, or ask about the code"
        isFocused
        onSend={start}
        isBlocked={isPending || (picked !== undefined && keyIsMissing(providers, picked))}
        tools={
          <>
            <ModelPicker value={model} onPick={pick} />
            {picked && <EffortPicker value={usable} efforts={picked.efforts ?? [usable]} onPick={setEffort} />}
          </>
        }
        strip={<Places />}
      />
    </div>
  );
}

/** Where a chat begins. */
export function Home() {
  const isThere = useReady();

  return (
    <div {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.clouds)}>
        <Clouds of="home" />
      </div>
      <Link to="/" aria-label="All chats" {...stylex.props(buttonLook({ tone: 'ghost', size: 'icon' }), styles.back)}>
        <ChevronLeft size={20} aria-hidden />
      </Link>
      {isThere && (
        <div {...stylex.props(styles.column)}>
          <div {...stylex.props(styles.greeting)}>
            <Agent />
            <h1 {...stylex.props(styles.title)}>What should I work on?</h1>
          </div>
          <NewChat />
        </div>
      )}
    </div>
  );
}
