import type { CodeViewItem, FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import type { CodeViewDiffItem, CodeViewHandle } from "@pierre/diffs/react";
import type { DiffWalkthrough, DiffWalkthroughNote } from "@t3tools/contracts/diffWalkthrough";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  HistoryIcon,
  HourglassIcon,
  MessageCircleQuestionIcon,
  RefreshCwIcon,
} from "lucide-react";
import { memo, useCallback, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { fnv1a32, useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";

import ChatMarkdown from "../ChatMarkdown";
import { DiffPanelLoadingState } from "../DiffPanelShell";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Group, GroupSeparator } from "../ui/group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DiffFileFoldButton,
  DiffFileHeaderMetadata,
  pressedDiffHeaderFileKey,
  REPLACE_FILE_COUNTS_CSS,
} from "./DiffFileHeaderControls";
import {
  buildDiffWalkthroughSections,
  clampDiffWalkthroughSectionIndex,
  DIFF_WALKTHROUGH_ATTENTION_LABELS,
  diffWalkthroughSideToDiffSide,
  firstUnreviewedSectionIndex,
  formatDiffWalkthroughNoteRange,
  formatDiffWalkthroughOrdinal,
  isDiffWalkthroughSectionReviewed,
  sectionIndexAfterReview,
  unviewedSectionFiles,
  type DiffWalkthroughGenerateState,
  type DiffWalkthroughSection,
  type DiffWalkthroughSectionNote,
} from "./diffWalkthroughView.logic";
import { CopyWalkthroughLinkButton } from "./CopyWalkthroughLinkButton";
import { StyledDiffCodeView } from "./StyledDiffCodeView";
import { useScopedCodeViewFileReveal } from "./useScopedCodeViewFileReveal";

/** The walkthrough itself, as far as the caller has it. */
export type DiffWalkthroughViewSource =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "empty" }
  | {
      readonly kind: "ready";
      readonly walkthrough: DiffWalkthrough;
      /** From `diffWalkthroughStaleNotice`: set when it was written for another revision. */
      readonly staleNotice: string | null;
    };

/** One changed file of the diff the walkthrough describes, parsed for the code view. */
export interface DiffWalkthroughViewFile {
  /** The code view's item id, `buildFileDiffRenderKey` of the file. */
  readonly key: string;
  readonly path: string;
  readonly fileDiff: FileDiffMetadata;
  readonly additions: number;
  readonly deletions: number;
}

/** The diff's files, which the sections need whole before they can be numbered. */
export type DiffWalkthroughViewFiles =
  | { readonly kind: "loading"; readonly label: string }
  | { readonly kind: "error"; readonly message: string; readonly onRetry?: () => void }
  | { readonly kind: "ready"; readonly files: ReadonlyArray<DiffWalkthroughViewFile> };

/** Per-file viewed state, shared with whatever other view of the diff keeps it. */
export interface DiffWalkthroughViewedFiles {
  readonly isViewed: (path: string) => boolean;
  /** The file changed since it was marked viewed. */
  readonly isStale?: (path: string) => boolean;
  readonly setViewed: (path: string, viewed: boolean) => void;
}

/** The step actions, for keybindings held outside the view. */
export interface DiffWalkthroughViewHandle {
  readonly previous: () => void;
  readonly next: () => void;
  readonly markReviewedAndContinue: () => void;
}

/** The server writing a walkthrough on its own, as `useDiffWalkthroughBackgroundRun` reads it. */
export interface DiffWalkthroughBackground {
  readonly state: DiffWalkthroughGenerateState;
  /** Starts a run. Absent where this client may not. */
  readonly onStart: (() => void) | undefined;
}

export interface DiffWalkthroughViewProps {
  readonly source: DiffWalkthroughViewSource;
  readonly files: DiffWalkthroughViewFiles;
  /** Null where the diff keeps no viewed state; sections then step without being marked. */
  readonly viewed: DiffWalkthroughViewedFiles | null;
  /** The diff's identity. The reader's section and folds start over when it changes. */
  readonly resetKey: string;
  /** Hands the walkthrough to an agent in a thread. Absent where this client cannot. */
  readonly onGenerate?: (() => void) | undefined;
  /** Whether that thread is the one beside the view or a new one. */
  readonly generateThread?: "this" | "new" | undefined;
  /** A generate press is still opening its thread. */
  readonly generatePending?: boolean | undefined;
  /** The background run. Absent where the host offers none. */
  readonly background?: DiffWalkthroughBackground | undefined;
  /** What an empty walkthrough would say about this diff. */
  readonly emptyDescription?: string;
  /** Loads whole files so the reader can expand context around a hunk. */
  readonly loadDiffFiles?: FileDiffContentsLoader | undefined;
  /** A host's own line wrapping, where it keeps one apart from the client setting. */
  readonly wordWrap?: boolean | undefined;
  /** For links in note bodies. */
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
  readonly handleRef?: Ref<DiffWalkthroughViewHandle>;
  /** The diff's scrolling element, for a host that reacts to the reader scrolling. */
  readonly scrollerRef?: ((node: HTMLDivElement | null) => void) | undefined;
}

const NO_FOLDS: ReadonlySet<string> = new Set();

/**
 * A note the reader opened or closed by hand, and whether its file was folded then. The choice
 * holds only while the file stays that way, so folding a file folds its notes with it.
 */
interface NoteOverride {
  readonly open: boolean;
  readonly fileCollapsed: boolean;
}

/**
 * An agent's guide to a diff, one section at a time: a group of whole files with the intent
 * behind them, its notes as links into the files, and the files themselves. Unviewed files are
 * open and viewed ones folded, and a note's explanation follows its file; the reader marks a
 * section reviewed and moves on.
 */
export function DiffWalkthroughView(props: DiffWalkthroughViewProps) {
  const { source, files, background } = props;
  const runState = background?.state.kind ?? "idle";
  if (source.kind === "loading") {
    return <p className="px-4 py-5 text-sm text-muted-foreground">Loading walkthrough...</p>;
  }
  if (source.kind === "error") {
    return <p className="px-4 py-5 text-sm text-muted-foreground">{source.message}</p>;
  }
  if (source.kind === "empty") {
    if (runState === "running") {
      return (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Reading the change...</EmptyTitle>
            <EmptyDescription>
              A walkthrough is being written in the background. It shows here when it is ready.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }
    const hasAction = props.onGenerate !== undefined || background?.onStart !== undefined;
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No walkthrough yet</EmptyTitle>
          <EmptyDescription>
            {props.emptyDescription ??
              "An agent can group these changes by intent, in the order to read them, and say what each one is for."}
          </EmptyDescription>
        </EmptyHeader>
        {!hasAction && runState !== "failed" ? null : (
          <EmptyContent>
            <WalkthroughRunNotice background={background} />
            {hasAction ? (
              <GenerateWalkthroughAction
                verb="Generate"
                onGenerate={props.onGenerate}
                generateThread={props.generateThread}
                generatePending={props.generatePending}
                background={background}
              />
            ) : null}
          </EmptyContent>
        )}
      </Empty>
    );
  }
  if (files.kind === "loading") return <DiffPanelLoadingState label={files.label} />;
  if (files.kind === "error") {
    return (
      <div className="flex flex-col items-start gap-2 px-4 py-5 text-sm text-muted-foreground">
        <p>{files.message}</p>
        {files.onRetry === undefined ? null : (
          <Button type="button" size="xs" variant="outline" onClick={files.onRetry}>
            Retry
          </Button>
        )}
      </div>
    );
  }
  return (
    <WalkthroughSections
      {...props}
      walkthrough={source.walkthrough}
      staleNotice={source.staleNotice}
      diffFiles={files.files}
    />
  );
}

function WalkthroughSections({
  walkthrough,
  staleNotice,
  diffFiles,
  viewed,
  resetKey,
  onGenerate,
  generateThread,
  generatePending,
  background,
  loadDiffFiles,
  wordWrap,
  cwd,
  environmentId,
  handleRef,
  scrollerRef,
}: DiffWalkthroughViewProps & {
  readonly walkthrough: DiffWalkthrough;
  readonly staleNotice: string | null;
  readonly diffFiles: ReadonlyArray<DiffWalkthroughViewFile>;
}) {
  const { resolvedTheme } = useTheme();
  const settings = useClientSettings();
  const hasGenerateAction = onGenerate !== undefined || background?.onStart !== undefined;
  const generateProps = { onGenerate, generateThread, generatePending, background };
  const fileByPath = useMemo(
    () => new Map(diffFiles.map((file) => [file.path, file] as const)),
    [diffFiles],
  );
  const { summary, sections } = useMemo(
    () => buildDiffWalkthroughSections(walkthrough, [...fileByPath.keys()]),
    [fileByPath, walkthrough],
  );

  // Held with the diff they belong to, so a new diff starts on its first section with no file
  // folded against its viewed state, without an effect to reset them.
  const [position, setPosition] = useState({ key: resetKey, index: 0 });
  const [folds, setFolds] = useState({ key: resetKey, toggled: NO_FOLDS });
  const index = clampDiffWalkthroughSectionIndex(
    position.key === resetKey ? position.index : 0,
    sections.length,
  );
  const toggled = folds.key === resetKey ? folds.toggled : NO_FOLDS;
  const section = sections[index];
  const isViewed = useCallback((path: string) => viewed?.isViewed(path) ?? false, [viewed]);

  const goTo = useCallback(
    (next: number) => setPosition({ key: resetKey, index: next }),
    [resetKey],
  );
  // A file the reader folded or opened by hand follows its viewed state again once it changes.
  const setFold = useCallback(
    (paths: ReadonlyArray<string>, change: "toggle" | "follow-viewed") =>
      setFolds((current) => {
        const next = new Set(current.key === resetKey ? current.toggled : NO_FOLDS);
        for (const path of paths) {
          if (change === "follow-viewed" || next.has(path)) next.delete(path);
          else next.add(path);
        }
        return { key: resetKey, toggled: next };
      }),
    [resetKey],
  );
  const toggleFold = useCallback((path: string) => setFold([path], "toggle"), [setFold]);
  const setFileViewed = useCallback(
    (path: string, next: boolean) => {
      viewed?.setViewed(path, next);
      setFold([path], "follow-viewed");
    },
    [setFold, viewed],
  );

  const sectionReviewed =
    section !== undefined && viewed !== null && isDiffWalkthroughSectionReviewed(section, isViewed);
  const isLast = index === sections.length - 1;
  const previous = useCallback(() => goTo(index - 1), [goTo, index]);
  const next = useCallback(() => goTo(index + 1), [goTo, index]);
  const markReviewedAndContinue = useCallback(() => {
    if (section === undefined) return;
    if (viewed !== null) {
      const paths = unviewedSectionFiles(section, isViewed);
      for (const path of paths) viewed.setViewed(path, true);
      setFold(paths, "follow-viewed");
    }
    goTo(sectionIndexAfterReview(index, sections.length));
  }, [goTo, index, isViewed, section, sections.length, setFold, viewed]);
  useImperativeHandle(handleRef, () => ({ previous, next, markReviewedAndContinue }), [
    markReviewedAndContinue,
    next,
    previous,
  ]);

  if (section === undefined) {
    return <p className="px-4 py-5 text-sm text-muted-foreground">This diff has no changes.</p>;
  }

  const reviewLabel = sectionReviewed
    ? isLast
      ? "Reviewed"
      : "Continue"
    : isLast
      ? "Mark reviewed"
      : "Mark reviewed and continue";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Previous section"
          disabled={index === 0}
          onClick={previous}
        >
          <ChevronLeftIcon />
        </Button>
        <ol
          aria-label="Sections"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {sections.map((entry, entryIndex) => (
            <SectionStep
              key={entry.id}
              section={entry}
              index={entryIndex}
              current={entryIndex === index}
              reviewed={viewed !== null && isDiffWalkthroughSectionReviewed(entry, isViewed)}
              onSelect={goTo}
            />
          ))}
        </ol>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Next section"
          disabled={isLast}
          onClick={next}
        >
          <ChevronRightIcon />
        </Button>
        <CopyWalkthroughLinkButton />
        {/* A stale walkthrough offers this in its notice instead. */}
        {!hasGenerateAction || staleNotice !== null ? null : (
          <GenerateWalkthroughAction {...generateProps} verb="Regenerate" iconOnly />
        )}
        {viewed === null ? null : (
          <Button
            type="button"
            size="xs"
            variant={sectionReviewed ? "outline" : "default"}
            disabled={sectionReviewed && isLast}
            onClick={markReviewedAndContinue}
          >
            {sectionReviewed && isLast ? <CheckIcon /> : null}
            {reviewLabel}
          </Button>
        )}
      </div>
      {staleNotice === null ? null : (
        <div className="shrink-0 border-b border-border/60 p-2">
          <Alert variant="warning" controlAlignment="first-line">
            <HistoryIcon />
            <AlertTitle>{staleNotice}</AlertTitle>
            <AlertDescription>
              Its notes may point at lines that have changed since.
            </AlertDescription>
            {!hasGenerateAction ? null : (
              <AlertAction>
                <GenerateWalkthroughAction {...generateProps} verb="Regenerate" />
              </AlertAction>
            )}
          </Alert>
        </div>
      )}
      {background === undefined || background.state.kind === "idle" ? null : (
        <div className="shrink-0 border-b border-border/60 p-2">
          <WalkthroughRunNotice background={background} replacing />
        </div>
      )}
      <div className="@container flex min-h-0 flex-1 flex-col">
        {/* Keyed by section, so each one opens at its top in both columns. */}
        <SectionBody
          key={`${resetKey}:${section.id}`}
          section={section}
          ordinal={formatDiffWalkthroughOrdinal(index, sections.length)}
          summary={index === 0 ? summary : null}
          fileByPath={fileByPath}
          viewed={viewed}
          toggled={toggled}
          onToggleFold={toggleFold}
          onSetFileViewed={setFileViewed}
          done={
            isLast && sectionReviewed
              ? { firstUnreviewed: firstUnreviewedSectionIndex(sections, isViewed) }
              : null
          }
          onGoToSection={goTo}
          resolvedTheme={resolvedTheme}
          diffLayout={settings.diffLayout}
          wordWrap={wordWrap ?? settings.wordWrap}
          loadDiffFiles={loadDiffFiles}
          cwd={cwd}
          environmentId={environmentId}
          scrollerRef={scrollerRef}
        />
      </div>
    </div>
  );
}

const GENERATE_THREAD_DESCRIPTIONS = {
  this: "Leaves the request in this thread's composer to read over and send.",
  new: "Opens a thread with the request in its composer to read over and send.",
} as const;

/**
 * Generate split in two: the button hands the walkthrough to a thread as it always has, and its
 * menu also offers the server writing it in the background. Off while either is under way.
 */
function GenerateWalkthroughAction({
  verb,
  iconOnly = false,
  onGenerate,
  generateThread = "this",
  generatePending = false,
  background,
}: Pick<
  DiffWalkthroughViewProps,
  "onGenerate" | "generateThread" | "generatePending" | "background"
> & {
  readonly verb: "Generate" | "Regenerate";
  /** The header's compact form. */
  readonly iconOnly?: boolean;
}) {
  const onStart = background?.onStart;
  const backgroundDisabledReason = background?.state.backgroundDisabledReason ?? null;
  const disabled = generatePending || background?.state.kind === "running";
  const primary = onGenerate ?? (backgroundDisabledReason === null ? onStart : undefined);
  const threadLabel = `${verb} in ${generateThread === "this" ? "this" : "a new"} thread`;
  const primaryLabel = generatePending
    ? "Opening..."
    : verb === "Generate"
      ? "Generate walkthrough"
      : "Regenerate";
  const size = iconOnly ? "icon-xs" : verb === "Generate" ? "sm" : "xs";
  const variant = verb === "Generate" ? "default" : "outline";
  return (
    <Group aria-label={`${verb} walkthrough`}>
      {iconOnly ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size={size}
                variant={variant}
                aria-label={onGenerate === undefined ? `${verb} in the background` : threadLabel}
                disabled={disabled || primary === undefined}
                onClick={primary}
              />
            }
          >
            <RefreshCwIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {generatePending
              ? "Opening..."
              : onGenerate === undefined
                ? `${verb} in the background`
                : threadLabel}
          </TooltipPopup>
        </Tooltip>
      ) : (
        <Button
          type="button"
          size={size}
          variant={variant}
          disabled={disabled || primary === undefined}
          onClick={primary}
        >
          {primaryLabel}
        </Button>
      )}
      <GroupSeparator />
      <Menu>
        <MenuTrigger
          disabled={disabled}
          render={
            <Button
              type="button"
              size={verb === "Generate" ? "icon-sm" : "icon-xs"}
              variant={variant}
              aria-label="Ways to write the walkthrough"
            />
          }
        >
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="end" side="bottom">
          {onGenerate === undefined ? null : (
            <MenuItem onClick={onGenerate}>
              <span className="flex min-w-0 flex-col">
                <span>{threadLabel}</span>
                <span className="text-xs text-muted-foreground">
                  {GENERATE_THREAD_DESCRIPTIONS[generateThread]}
                </span>
              </span>
            </MenuItem>
          )}
          {onStart === undefined ? null : (
            <MenuItem disabled={backgroundDisabledReason !== null} onClick={onStart}>
              <span className="flex min-w-0 flex-col">
                <span>{verb} in the background</span>
                <span className="text-xs text-muted-foreground">
                  {backgroundDisabledReason ??
                    "Written read-only on this environment. It shows here when it is ready."}
                </span>
              </span>
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>
    </Group>
  );
}

/**
 * The background run's state where the view has room for it: under the header over a stored
 * walkthrough (`replacing`), or above the generate action when there is none. Nothing when idle.
 */
function WalkthroughRunNotice({
  background,
  replacing = false,
}: {
  readonly background: DiffWalkthroughBackground | undefined;
  readonly replacing?: boolean;
}) {
  if (background === undefined) return null;
  const { state, onStart } = background;
  if (state.kind === "running") {
    return (
      <Alert variant="info">
        <HourglassIcon />
        <AlertTitle>Reading the change...</AlertTitle>
        <AlertDescription>
          {replacing
            ? "A new walkthrough replaces this one when it is ready."
            : "A walkthrough is being written in the background."}
        </AlertDescription>
      </Alert>
    );
  }
  if (state.kind !== "failed") return null;
  return (
    <Alert variant="error" controlAlignment="first-line">
      <CircleAlertIcon />
      <AlertTitle>The background walkthrough failed</AlertTitle>
      <AlertDescription>{state.detail}</AlertDescription>
      {onStart === undefined || state.backgroundDisabledReason !== null ? null : (
        <AlertAction>
          <Button type="button" size="xs" variant="outline" onClick={onStart}>
            Retry
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
}

const SectionStep = memo(function SectionStep({
  section,
  index,
  current,
  reviewed,
  onSelect,
}: {
  readonly section: DiffWalkthroughSection;
  readonly index: number;
  readonly current: boolean;
  readonly reviewed: boolean;
  readonly onSelect: (index: number) => void;
}) {
  return (
    <li className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-current={current ? "step" : undefined}
              aria-label={`${section.title}${reviewed ? ", reviewed" : ""}`}
              className={cn(
                "flex size-5 items-center justify-center rounded-full text-3xs font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                current
                  ? "bg-primary text-primary-foreground"
                  : reviewed
                    ? "bg-success/12 text-success hover:bg-success/20"
                    : "bg-muted text-muted-foreground hover:bg-accent hover:text-accent-foreground",
              )}
              onClick={() => onSelect(index)}
            />
          }
        >
          {reviewed && !current ? <CheckIcon aria-hidden className="size-3" /> : index + 1}
        </TooltipTrigger>
        <TooltipPopup side="bottom">{section.title}</TooltipPopup>
      </Tooltip>
    </li>
  );
});

function SectionBody({
  section,
  ordinal,
  summary,
  fileByPath,
  viewed,
  toggled,
  onToggleFold,
  onSetFileViewed,
  done,
  onGoToSection,
  resolvedTheme,
  diffLayout,
  wordWrap,
  loadDiffFiles,
  cwd,
  environmentId,
  scrollerRef,
}: {
  readonly section: DiffWalkthroughSection;
  readonly ordinal: string;
  /** The walkthrough's own summary, shown over its first section. */
  readonly summary: string | null;
  readonly fileByPath: ReadonlyMap<string, DiffWalkthroughViewFile>;
  readonly viewed: DiffWalkthroughViewedFiles | null;
  /** Files the reader folded or opened against their viewed state. */
  readonly toggled: ReadonlySet<string>;
  readonly onToggleFold: (path: string) => void;
  readonly onSetFileViewed: (path: string, viewed: boolean) => void;
  /** Set on the last section once it is reviewed. */
  readonly done: { readonly firstUnreviewed: number | null } | null;
  readonly onGoToSection: (index: number) => void;
  readonly resolvedTheme: "light" | "dark";
  readonly diffLayout: "stacked" | "split";
  readonly wordWrap: boolean;
  readonly loadDiffFiles: FileDiffContentsLoader | undefined;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
  readonly scrollerRef: ((node: HTMLDivElement | null) => void) | undefined;
}) {
  const [viewer, setViewer] = useState<CodeViewHandle<undefined, undefined> | null>(null);
  const sectionFiles = useMemo(
    () =>
      section.files.flatMap((path) => {
        const file = fileByPath.get(path);
        return file === undefined ? [] : [file];
      }),
    [fileByPath, section.files],
  );
  const isCollapsed = useCallback(
    (path: string) => (viewed?.isViewed(path) ?? false) !== toggled.has(path),
    [toggled, viewed],
  );
  const items = useMemo<CodeViewDiffItem<undefined>[]>(
    () =>
      sectionFiles.map((file) => {
        const collapsed = isCollapsed(file.path);
        const viewedMark =
          viewed === null
            ? ""
            : `${viewed.isViewed(file.path) ? "v" : ""}${viewed.isStale?.(file.path) ? "s" : ""}`;
        return {
          id: file.key,
          type: "diff" as const,
          fileDiff: file.fileDiff,
          collapsed,
          version: fnv1a32(`${collapsed ? "1" : "0"}:${viewedMark}`),
        };
      }),
    [isCollapsed, sectionFiles, viewed],
  );
  const expandedFileKeys = useMemo(
    () => items.filter((item) => item.collapsed !== true).map((item) => item.id),
    [items],
  );
  const requestReveal = useScopedCodeViewFileReveal(viewer, section.id, expandedFileKeys);
  // Explanations open with their file. The section is keyed, so overrides start over with it.
  const [noteOverrides, setNoteOverrides] = useState<ReadonlyMap<string, NoteOverride>>(
    () => new Map(),
  );
  const explainedNotes = useMemo(
    () => section.notes.filter((entry) => entry.note.body !== undefined),
    [section.notes],
  );
  const isNoteOpen = (entry: DiffWalkthroughSectionNote) => {
    const fileCollapsed = isCollapsed(entry.note.path);
    const override = noteOverrides.get(entry.key);
    return override !== undefined && override.fileCollapsed === fileCollapsed
      ? override.open
      : !fileCollapsed;
  };
  const setNotesOpen = (entries: ReadonlyArray<DiffWalkthroughSectionNote>, open: boolean) =>
    setNoteOverrides((current) => {
      const next = new Map(current);
      for (const entry of entries) {
        next.set(entry.key, { open, fileCollapsed: isCollapsed(entry.note.path) });
      }
      return next;
    });
  const anyNoteOpen = explainedNotes.some(isNoteOpen);
  const revealNote = useCallback(
    (note: DiffWalkthroughNote) => {
      const file = fileByPath.get(note.path);
      if (file === undefined) return;
      if (isCollapsed(note.path)) onToggleFold(note.path);
      const side = diffWalkthroughSideToDiffSide(note.side);
      requestReveal(file.key, { start: note.start, end: note.end, side, endSide: side });
    },
    [fileByPath, isCollapsed, onToggleFold, requestReveal],
  );

  // Read through refs rather than closed over: the viewer memoizes each visible file's header
  // portal on these callbacks, so a fresh identity per tick would rebuild every header.
  const viewedRef = useRef(viewed);
  viewedRef.current = viewed;
  const onSetFileViewedRef = useRef(onSetFileViewed);
  onSetFileViewedRef.current = onSetFileViewed;
  const onToggleFoldRef = useRef(onToggleFold);
  onToggleFoldRef.current = onToggleFold;
  const fileByKey = useMemo(
    () => new Map(sectionFiles.map((file) => [file.key, file] as const)),
    [sectionFiles],
  );
  const renderHeaderPrefix = useCallback(
    (item: CodeViewItem<undefined>) => {
      const file = fileByKey.get(item.id);
      return file === undefined ? null : (
        <DiffFileFoldButton
          fileKey={item.id}
          collapsed={item.collapsed === true}
          onToggle={() => onToggleFoldRef.current(file.path)}
        />
      );
    },
    [fileByKey],
  );
  const renderHeaderMetadata = useCallback(
    (item: CodeViewItem<undefined>) => {
      const file = fileByKey.get(item.id);
      if (file === undefined) return null;
      const viewedFiles = viewedRef.current;
      const fileNote = section.fileNotes.get(file.path);
      const metadata = (
        <DiffFileHeaderMetadata
          additions={file.additions}
          deletions={file.deletions}
          {...(viewedFiles === null
            ? {}
            : {
                viewed: {
                  viewed: viewedFiles.isViewed(file.path),
                  stale: viewedFiles.isStale?.(file.path) ?? false,
                  onViewedChange: (next: boolean) => onSetFileViewedRef.current(file.path, next),
                },
              })}
        />
      );
      return fileNote === undefined ? (
        metadata
      ) : (
        <span className="flex min-w-0 items-center gap-3">
          <Tooltip>
            <TooltipTrigger
              render={<span className="max-w-64 truncate text-2xs text-muted-foreground" />}
            >
              {fileNote}
            </TooltipTrigger>
            <TooltipPopup side="bottom">{fileNote}</TooltipPopup>
          </Tooltip>
          {metadata}
        </span>
      );
    },
    [fileByKey, section.fileNotes],
  );
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const options = useMemo(
    () => ({
      diffStyle: diffLayout === "split" ? ("split" as const) : ("unified" as const),
      lineDiffType: "none" as const,
      overflow: wordWrap ? ("wrap" as const) : ("scroll" as const),
      theme: diffThemeName,
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
      themeType: resolvedTheme,
      stickyHeaders: true,
      ...(loadDiffFiles === undefined ? {} : { loadDiffFiles }),
    }),
    [diffLayout, diffThemeName, loadDiffFiles, resolvedTheme, wordWrap],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col @2xl:flex-row">
      <div className="max-h-[40%] shrink-0 overflow-y-auto border-b border-border/60 px-4 py-3 @2xl:max-h-none @2xl:w-80 @2xl:border-r @2xl:border-b-0">
        {summary === null ? null : (
          <p className="mb-4 text-xs leading-5 text-muted-foreground">{summary}</p>
        )}
        <div className="flex h-5 items-center justify-between gap-2">
          <p className="font-mono text-2xs tabular-nums text-muted-foreground">{ordinal}</p>
          {explainedNotes.length === 0 ? null : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={anyNoteOpen ? "Collapse all notes" : "Expand all notes"}
                    onClick={() => setNotesOpen(explainedNotes, !anyNoteOpen)}
                  />
                }
              >
                {anyNoteOpen ? <ChevronsDownUpIcon /> : <ChevronsUpDownIcon />}
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {anyNoteOpen ? "Collapse all notes" : "Expand all notes"}
              </TooltipPopup>
            </Tooltip>
          )}
        </div>
        <h2 className="mt-1 text-sm font-medium text-foreground">{section.title}</h2>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">{section.summary}</p>
        {section.attention === null ? null : (
          <div className="mt-3 flex flex-col items-start gap-1">
            <Badge size="sm" variant="warning">
              {DIFF_WALKTHROUGH_ATTENTION_LABELS[section.attention.kind]}
            </Badge>
            <p className="text-xs leading-5 text-foreground">{section.attention.note}</p>
          </div>
        )}
        {section.notes.length === 0 ? null : (
          <ul className="mt-3 space-y-0.5">
            {section.notes.map((entry) => (
              <SectionNote
                key={entry.key}
                entry={entry}
                open={isNoteOpen(entry)}
                onOpenChange={(open) => setNotesOpen([entry], open)}
                onReveal={revealNote}
                cwd={cwd}
                environmentId={environmentId}
              />
            ))}
          </ul>
        )}
        {section.questions.length === 0 ? null : (
          <div className="mt-4">
            <h3 className="text-xs font-medium text-muted-foreground">Questions to consider</h3>
            <ul className="mt-1.5 space-y-1">
              {section.questions.map((question) => (
                <li key={question} className="flex items-start gap-1.5 text-xs text-foreground">
                  <MessageCircleQuestionIcon
                    aria-hidden
                    className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                  />
                  {question}
                </li>
              ))}
            </ul>
          </div>
        )}
        {done === null ? null : (
          <div className="mt-4">
            {done.firstUnreviewed === null ? (
              <Alert variant="success">
                <CircleCheckIcon />
                <AlertTitle>Walkthrough reviewed</AlertTitle>
                <AlertDescription>Every file in every section is marked viewed.</AlertDescription>
              </Alert>
            ) : (
              <Alert variant="info" controlAlignment="first-line">
                <CircleCheckIcon />
                <AlertTitle>Last section reviewed</AlertTitle>
                <AlertDescription>An earlier section still has files to view.</AlertDescription>
                <AlertAction>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onGoToSection(done.firstUnreviewed ?? 0)}
                  >
                    Go to section {done.firstUnreviewed + 1}
                  </Button>
                </AlertAction>
              </Alert>
            )}
          </div>
        )}
      </div>
      <div
        className="relative min-h-0 min-w-0 flex-1"
        onClickCapture={(event) => {
          const fileKey = pressedDiffHeaderFileKey(event);
          const file = fileKey === null ? undefined : fileByKey.get(fileKey);
          if (file !== undefined) onToggleFold(file.path);
        }}
      >
        {/* The viewer virtualizes against the element it scrolls, so it owns that element. */}
        <StyledDiffCodeView<undefined>
          className="@container h-full overflow-auto [scrollbar-gutter:stable]"
          {...(scrollerRef === undefined ? {} : { containerRef: scrollerRef })}
          viewerRef={setViewer}
          items={items}
          options={{
            ...options,
            // The viewer folds or unfolds a file itself, as find does to reveal a match.
            onItemCollapsedChange: (_item, nextItem) => {
              const file = fileByKey.get(nextItem.id);
              if (file !== undefined && isCollapsed(file.path) !== (nextItem.collapsed === true))
                onToggleFold(file.path);
            },
          }}
          renderHeaderPrefix={renderHeaderPrefix}
          renderHeaderMetadata={renderHeaderMetadata}
          unsafeCSSExtra={REPLACE_FILE_COUNTS_CSS}
        />
      </div>
    </div>
  );
}

function SectionNote({
  entry,
  open,
  onOpenChange,
  onReveal,
  cwd,
  environmentId,
}: {
  readonly entry: DiffWalkthroughSectionNote;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onReveal: (note: DiffWalkthroughNote) => void;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
}) {
  const { note } = entry;
  const row = (
    <button
      type="button"
      className="flex min-w-0 flex-1 flex-col items-start gap-0.5 py-1 text-left"
      onClick={() => onReveal(note)}
    >
      <span className="text-xs text-foreground">{note.summary}</span>
      <span className="max-w-full truncate font-mono text-3xs text-muted-foreground">
        {formatDiffWalkthroughNoteRange(note)}
      </span>
    </button>
  );
  const rowClassName =
    "flex items-start gap-1 rounded-sm border-l-2 border-border/60 pr-1 pl-2 hover:border-primary hover:bg-accent/60";
  if (note.body === undefined) return <li className={rowClassName}>{row}</li>;
  return (
    <li>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <div className={rowClassName}>
          {row}
          <CollapsibleTrigger
            render={
              <Button type="button" size="icon-xs" variant="ghost" aria-label="Explanation" />
            }
          >
            <ChevronRightIcon className="transition-transform motion-reduce:transition-none in-data-panel-open:rotate-90" />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <div className="ml-0.5 border-l-2 border-border/60 py-1 pr-2 pl-3 text-xs">
            <ChatMarkdown text={note.body} cwd={cwd} environmentId={environmentId} />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}
