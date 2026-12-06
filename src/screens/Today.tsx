import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchActiveTopics,
  fetchEntriesForDate,
  fetchNotesForEntries,
  fetchTopicEntries,
  fetchTopicNotes,
  generateEntryNow,
  markEntryOpened,
} from "../lib/api";
import ConclusionFlow from "../components/ConclusionFlow";
import { BookEnd } from "../components/BookDay";
import { GenerationDelayedError } from "../lib/entitlements";
import { refreshDailyReminder, reminderTopicForDate } from "../lib/notifications";
import { loadTodayCache, saveTodayCache } from "../lib/cache";
import { errorCopy, logError, type ErrorKind } from "../lib/errors";
import { formatLongDate, todayLocal } from "../lib/dates";
import type { DailyEntry, Note, Topic } from "../lib/types";
import EntryCard from "../components/EntryCard";
import NoteComposer from "../components/NoteComposer";

type LoadState = "loading" | "ready" | "error";

interface Props {
  /** Routes to the Threads tab with the New thread sheet already open.
   *  Optional so Today stays renderable anywhere (tests, replay). */
  onStartFirstThread?: () => void;
  /** Changes when the Today tab is tapped again: return to the thread list. */
  homeSignal?: number;
}

export default function Today({ onStartFirstThread, homeSignal }: Props) {
  const date = todayLocal();
  const [state, setState] = useState<LoadState>("loading");
  const [failure, setFailure] = useState<{ kind: ErrorKind; code: string } | null>(null);
  const [offline, setOffline] = useState(false);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [entries, setEntries] = useState<DailyEntry[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  // With several threads Today is a list; this is true once one is opened.
  const [opened, setOpened] = useState(false);
  const [generating, setGenerating] = useState(false);
  useEffect(() => setOpened(false), [homeSignal]);
  const [genError, setGenError] = useState("");
  const [concluding, setConcluding] = useState<Topic | null>(null);
  // Book threads: the thread's passages oldest first, fetched on the first
  // Previous, and the one on screen when it is not today's.
  const [passages, setPassages] = useState<DailyEntry[] | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [navBusy, setNavBusy] = useState(false);
  const [navError, setNavError] = useState("");

  const load = useCallback(async () => {
    try {
      const t = await fetchActiveTopics();
      const e = await fetchEntriesForDate(date);
      const n = await fetchNotesForEntries(e.map((x) => x.id));
      setTopics(t);
      setEntries(e);
      setNotes(n);
      setOffline(false);
      setState("ready");
      saveTodayCache({ date, topics: t, entries: e, notes: n });
      // Open on the same thread the reminder is about, so tapping the
      // notification and opening the app cold land in the same place.
      setSelectedTopicId((cur) => cur ?? reminderTopicForDate(t, date)?.id ?? null);

      // (Re)schedule the daily verse reminder. Native only (no-ops on web) and
      // fire-and-forget so it never blocks the screen. Settings calls the same
      // helper after a save, so the two paths can't drift.
      void refreshDailyReminder();
    } catch (e) {
      // Never a bare catch here again: one message for four causes is exactly
      // what hid the 25 Aug column-grant outage behind "couldn't reach the
      // server". Classify first, then fall back.
      const failed = logError("Today.load", e);
      setFailure({ kind: failed.kind, code: failed.code });
      const cached = loadTodayCache(date);
      if (cached) {
        setTopics(cached.topics);
        setEntries(cached.entries);
        setNotes(cached.notes);
        setOffline(true);
        setState("ready");
        setSelectedTopicId(
          (cur) => cur ?? reminderTopicForDate(cached.topics, date)?.id ?? null,
        );
      } else {
        setState("error");
      }
    }
  }, [date]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedTopic = useMemo(
    () => topics.find((t) => t.id === selectedTopicId) ?? null,
    [topics, selectedTopicId],
  );
  const entry = useMemo(
    () => entries.find((e) => e.topic_id === selectedTopicId) ?? null,
    [entries, selectedTopicId],
  );
  const shown = useMemo(
    () => passages?.find((e) => e.id === viewingId) ?? entry,
    [passages, viewingId, entry],
  );
  const entryNotes = useMemo(
    () => (shown ? notes.filter((n) => n.entry_id === shown.id) : []),
    [notes, shown],
  );
  useEffect(() => {
    setPassages(null);
    setViewingId(null);
    setNavError("");
  }, [selectedTopicId]);
  // Previous / Next sit under the passage, so a new passage starts from the top.
  const shownId = shown?.id;
  const lastShown = useRef(shownId);
  useEffect(() => {
    if (lastShown.current && shownId && lastShown.current !== shownId) window.scrollTo({ top: 0 });
    lastShown.current = shownId;
  }, [shownId]);

  async function previousPassage() {
    if (!selectedTopicId || !shown) return;
    setNavBusy(true);
    setNavError("");
    try {
      let list = passages;
      if (!list) {
        const [e, n] = await Promise.all([fetchTopicEntries(selectedTopicId), fetchTopicNotes(selectedTopicId)]);
        list = e.reverse();
        setPassages(list);
        setNotes((cur) => [...cur, ...n.filter((x) => !cur.some((c) => c.id === x.id))]);
      }
      const i = list.findIndex((e) => e.id === shown.id);
      if (i > 0) setViewingId(list[i - 1].id);
    } catch (e) {
      logError("Today.previousPassage", e);
      setNavError("Couldn't load that passage. Try again in a moment.");
    } finally {
      setNavBusy(false);
    }
  }

  async function nextPassage() {
    if (!selectedTopicId || !shown || !entry) return;
    setNavError("");
    if (shown.id !== entry.id) {
      const next = passages![passages!.findIndex((e) => e.id === shown.id) + 1];
      setViewingId(!next || next.id === entry.id ? null : next.id);
      return;
    }
    setNavBusy(true);
    try {
      await generateEntryNow(selectedTopicId, entry.id);
      setPassages(null);
      await load();
    } catch {
      setNavError("The next passage isn't ready yet. Try again in a few minutes.");
    } finally {
      setNavBusy(false);
    }
  }

  // A book thread moves on only once its entry has been seen. Recorded the
  // first time it is on screen; never from the cached offline copy.
  useEffect(() => {
    if (entry?.book_section && !entry.opened_on && !offline) void markEntryOpened(entry.id);
  }, [entry, offline]);

  // A book day costs nothing to fetch (the writing already exists), so a
  // missing one is fetched straight away rather than behind a button.
  const autoFetched = useRef<string | null>(null);
  useEffect(() => {
    if (state !== "ready" || offline || entry || !selectedTopic?.book_number) return;
    if (autoFetched.current === selectedTopic.id) return;
    autoFetched.current = selectedTopic.id;
    void generate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, offline, entry, selectedTopic]);

  async function generate() {
    if (!selectedTopicId) return;
    setGenerating(true);
    setGenError("");
    try {
      await generateEntryNow(selectedTopicId);
      await load();
    } catch (e) {
      // GenerationDelayedError already carries user-safe wording; anything
      // else gets the same treatment rather than leaking an upstream message.
      setGenError(
        e instanceof GenerationDelayedError
          ? e.message
          : "Today's entry is running late. Try again in a little while.",
      );
    } finally {
      setGenerating(false);
    }
  }

  if (state === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <span className="font-display text-2xl italic text-muted">Gathering today…</span>
      </div>
    );
  }

  if (state === "error") {
    const copy = errorCopy(failure?.kind ?? "unknown");
    return (
      <div className="flex min-h-screen flex-col items-center justify-center px-8 text-center">
        <p className="font-display text-3xl">{copy.title}</p>
        <p className="mt-2 max-w-xs text-muted">{copy.body}</p>
        {failure && failure.kind !== "offline" && (
          // A tester's screenshot should be enough to diagnose this.
          <p className="mt-3 font-mono text-xs uppercase tracking-wider text-muted">
            code {failure.code}
          </p>
        )}
        <button
          onClick={() => void load()}
          className="pressable mt-6 min-h-[44px] rounded-xl bg-moss px-6 font-semibold text-white"
        >
          Try again
        </button>
      </div>
    );
  }

  const listMode = topics.length > 1 && !opened;

  return (
    <div className="mx-auto min-h-screen max-w-lg px-6 pb-28 pt-6">
      <header className="mb-6">
        <p className="text-sm font-semibold uppercase tracking-[0.2em] text-moss">Today</p>
        <h1 className="font-display text-3xl font-medium">{formatLongDate(date)}</h1>
      </header>

      {offline && (
        <p className="mb-4 rounded-xl bg-rust-soft px-4 py-2.5 text-sm font-semibold text-rust">
          Offline — showing your synced copy of today
        </p>
      )}

      {listMode && (
        <div className="space-y-3">
          {topics.map((t) => {
            const e = entries.find((x) => x.topic_id === t.id);
            return (
              <button
                key={t.id}
                onClick={() => {
                  setSelectedTopicId(t.id);
                  setOpened(true);
                }}
                className="pressable block min-h-[44px] w-full rounded-2xl border border-hairline bg-surface p-4 text-left"
              >
                <p className="font-display text-2xl font-medium text-moss">{t.title}</p>
                {e ? (
                  <>
                    {e.verse_text && (
                      <p className="mt-2 line-clamp-3 font-display text-lg leading-snug">
                        &ldquo;{e.verse_text.trim()}&rdquo;
                      </p>
                    )}
                    <p className="mt-2 text-sm text-muted">{e.verse_ref} ›</p>
                  </>
                ) : (
                  <p className="mt-2 text-sm text-muted">Today&rsquo;s entry is on its way ›</p>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* An empty Today is the end of the road for anyone who skipped
          onboarding. It used to say "head to the Threads tab" and offer
          nothing to tap — the single widest leak in the first-run funnel. */}
      {topics.length === 0 && (
        <div className="animate-rise rounded-2xl border border-hairline bg-surface p-6">
          <p className="font-display text-2xl">Nothing here yet</p>
          <p className="mt-2 text-muted">
            A thread is something you sense God may be speaking about — patience, a
            decision, a relationship. Name one and today&rsquo;s entry appears here.
          </p>
          {onStartFirstThread && (
            <button
              onClick={onStartFirstThread}
              className="pressable mt-5 min-h-[48px] w-full rounded-xl bg-moss py-3 font-semibold text-white"
            >
              Start your first thread
            </button>
          )}
        </div>
      )}

      {!listMode && topics.length > 1 && (
        <button
            onClick={() => setOpened(false)}
            className="pressable -ml-2 mb-3 flex min-h-[44px] items-center px-2 text-sm font-semibold text-moss"
          >
            ‹ All threads
          </button>
      )}

      {!listMode && selectedTopic && entry && (
        <>
          {/* One thread: just its name. Several: a way back to the list. */}
          <p className="mb-4 text-sm text-muted">
            <span className="font-semibold text-ink">{selectedTopic.title}</span>
          </p>
          <EntryCard
            entry={shown!}
            nav={shown!.book_section && !offline ? {
              busy: navBusy,
              error: navError,
              onPrevious: shown!.book_section.index > 1 ? () => void previousPassage() : undefined,
              onNext: shown!.book_section.index < shown!.book_section.count ? () => void nextPassage() : undefined,
            } : undefined}
            notes={entryNotes}
            offline={offline}
            onNoteAdded={(n) => setNotes((cur) => [...cur, n])}
          />
          {/* The general composer stays. A note that belongs to the whole day
              rather than to one question is still the common case, and it is
              where every note written before 8 Sep 2026 lives. It shows only
              the general notes now — per-question ones appear against their
              question inside the card. */}
          <NoteComposer
            entry={shown!}
            notes={entryNotes.filter((n) => n.ponder_index == null)}
            offline={offline}
            onAdded={(n) => setNotes((cur) => [...cur, n])}
          />
          {shown!.book_section && shown!.book_section.index === shown!.book_section.count && (
            <BookEnd book={selectedTopic.title} onFinish={() => setConcluding(selectedTopic)} />
          )}
        </>
      )}

      {concluding && (
        <ConclusionFlow
          topic={concluding}
          onClose={() => setConcluding(null)}
          onConcluded={() => {
            setConcluding(null);
            setSelectedTopicId(null);
            setOpened(false);
            void load();
          }}
        />
      )}

      {!listMode && selectedTopic && !entry && (
        <div className="animate-rise rounded-2xl border border-hairline bg-surface p-6">
          <p className="font-display text-2xl">
            {genError ? "Still coming" : "No entry yet for this thread"}
          </p>
          <p className="mt-2 text-muted">
            {genError
              ? `Today's entry for “${selectedTopic.title}” hasn't landed yet. Nothing is lost — try again shortly.`
              : `Today's generation hasn't landed yet for “${selectedTopic.title}” — or the thread is new. You can generate it now.`}
          </p>
          <button
            onClick={() => void generate()}
            disabled={generating || offline}
            className="pressable mt-5 min-h-[44px] w-full rounded-xl bg-moss py-3 font-semibold text-white disabled:opacity-60"
          >
            {generating ? "Listening for a word…" : "Generate today's entry"}
          </button>
          {genError && <p className="mt-3 text-sm text-muted">{genError}</p>}
        </div>
      )}
    </div>
  );
}
