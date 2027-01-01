import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { useEffect } from 'react';

import { effortChoice, modelChoice, nearestEffort, pickModel } from '../composer/choices.ts';
import { useChosenEnvironment, useChosenRepo } from '../composer/chosen-places.ts';
import { Composer } from '../composer/composer.tsx';
import { NEW, readDraft } from '../composer/draft.ts';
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
      [screen.phone]: 'calc(56px + env(safe-area-inset-top)) calc(12px + env(safe-area-inset-bottom))',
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
  const picked = pickModel(providers ?? [], model);
  const usable = picked ? nearestEffort(effort, picked.efforts) : effort;
  const repo = useChosenRepo();
  const environment = useChosenEnvironment();
  const navigate = useNavigate();

  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate, isPending } = useMutation({
    mutationFn: (setting: Setting) => startChat(readDraft(NEW), setting),
    onSuccess: (id) => navigate({ to: '/chats/$id', params: { id } }),
  });

  const start = () =>
    mutate({
      ...(repo && { repo: { url: repo.url, ...(repo.branch !== repo.usual && { branch: repo.branch }) } }),
      ...(environment && { environment }),
      ...(picked && { model: { provider: picked.provider, id: picked.id, effort: usable } }),
    });

  return (
    <Composer
      chat={NEW}
      placeholder="Describe a task, or ask about the code"
      isFocused
      onSend={start}
      isSending={isPending}
      tools={
        <>
          <ModelPicker value={model} onPick={setModel} />
          {picked && <EffortPicker value={usable} efforts={picked.efforts} onPick={setEffort} />}
        </>
      }
      strip={<Places />}
    />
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
        <ChevronLeft size={22} aria-hidden />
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
