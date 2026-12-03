import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ImportOpenPullTasksInput, ImportOpenPullTasksResult, TaskFileError, TaskRecord } from "../shared/tasks";
import { WORK_STATUS_META, type WorkStatus } from "../shared/work-status";
import { Button, SessionChip, type Theme } from "./controls";
import { GitHubPullLink } from "./github-pull-link";
import { useBoardLanguage, type Translate } from "./language";
import { taskFileErrorText } from "./task-items";
import { findRemoteWorkSessionState, type WorkSessionHost, type WorkSessionStates } from "./tracked-session-targets";
import { groupWorkItems, resolveWorkSessionChip, workSessionChipStateLabel, type WorkItem, type WorkSessionChip, type WorkStatusGroup } from "./work-items";

const INITIAL_GROUP_LIMIT = 8;
const LOAD_MORE_STEP = 12;

function statusColor(status: WorkStatus, theme: Theme) {
  const c = theme.colors;
  switch (status) {
    case "for-review": return c.statusWarning;
    case "in-progress": return c.accent;
    case "done": return c.statusSuccess;
    case "queued":
    case "canceled":
      return c.foregroundMuted;
  }
}

function sessionChipLabel(chip: WorkSessionChip, t: Translate) {
  const stateLabel = t(...workSessionChipStateLabel(chip.state));
  const runtime = [chip.provider, chip.model && chip.model !== chip.provider ? chip.model : null].filter(Boolean).join(" / ");
  return [chip.title, runtime || null, chip.hostLabel || null, stateLabel].filter(Boolean).join(" · ");
}

function RemoteCandidateChip({ chip, states, theme, onOpenHostSession }: {
  chip: WorkSessionChip;
  states?: WorkSessionStates;
  theme: Theme;
  onOpenHostSession?: (serverId: string, agentId: string) => void;
}) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const target = chip.remoteTarget;
  const targetKey = target ? JSON.stringify([target.id, target.hosts.map(host => host.serverId)]) : "";
  const [resolved, setResolved] = useState<{ key: string; match: { host: WorkSessionHost; running: boolean } | null }>();
  useEffect(() => {
    if (!target || !states) return;
    let active = true;
    void findRemoteWorkSessionState(target, states).then(match => {
      if (active) setResolved({ key: targetKey, match: match ?? null });
    });
    return () => { active = false; };
  }, [targetKey, states]);

  if (!target || !states || !onOpenHostSession) {
    return <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{sessionChipLabel(chip, t)}</Text>;
  }
  if (!resolved || resolved.key !== targetKey) {
    return (
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {[chip.title, t("세션 확인 중…", "Checking session…")].join(" · ")}
      </Text>
    );
  }
  if (!resolved.match) {
    return (
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {[chip.title, t("다른 기기 세션(미확인)", "Session on another host (unverified)")].join(" · ")}
      </Text>
    );
  }
  const activeChip = resolveWorkSessionChip(chip, resolved.match);
  return (
    <SessionChip
      theme={theme}
      label={sessionChipLabel(activeChip, t)}
      accessibilityLabel={t(`세션 열기 · ${activeChip.title}`, `Open session · ${activeChip.title}`)}
      onPress={() => onOpenHostSession(activeChip.serverId!, activeChip.id)}
    />
  );
}

type RowActions = {
  onOpen?: (id: string) => void;
  onOpenHostSession?: (serverId: string, agentId: string) => void;
  remoteSessionStates?: WorkSessionStates;
  onEditTask?: (task: TaskRecord) => void;
  onCreateSubtask?: (parent: TaskRecord) => void;
  onCreateFromItem?: (item: WorkItem) => void;
  canWriteTasks?: boolean;
};

function WorkRow({ item, theme, isChild = false, onOpen, onOpenHostSession, remoteSessionStates, onEditTask, onCreateSubtask, onCreateFromItem, canWriteTasks }: {
  item: WorkItem;
  theme: Theme;
  isChild?: boolean;
} & RowActions) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const pulls = item.pulls ?? (item.pull ? [item.pull] : []);
  const canAddSubtask = Boolean(
    canWriteTasks
    && onCreateSubtask
    && item.task
    && !item.task.parent
    && item.task.links.pulls.length === 0,
  );
  return (
    <View style={{ padding: isChild ? 8 : 10, borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, gap: 6 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {isChild && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusColor(item.status, theme) }} />}
        {item.taskKey && (
          <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>{item.taskKey}</Text>
          </View>
        )}
        <Text numberOfLines={2} style={{ color: c.foreground, fontSize: isChild ? 13 : 14, fontWeight: "600", flex: 1, minWidth: 120 }}>
          {item.title}
        </Text>
        {item.rollup && (
          <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 10, borderWidth: 1, borderColor: c.border }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
              {item.rollup.done}/{item.rollup.total}
            </Text>
          </View>
        )}
      </View>
      {!!item.externalNote && (
        <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 12 }}>{item.externalNote}</Text>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {[
            item.projectLabel,
            isChild ? t(...WORK_STATUS_META[item.status].label) : null,
            t(...item.reason),
          ].filter(Boolean).join(" · ")}
        </Text>
        {item.blocked && (
          <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 10, borderWidth: 1, borderColor: c.statusWarning }}>
            <Text style={{ color: c.statusWarning, fontSize: 11, fontWeight: "600" }}>{t("막힘", "Blocked")}</Text>
          </View>
        )}
        {item.decisionCount > 0 && (
          <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 10, borderWidth: 1, borderColor: c.accent }}>
            <Text style={{ color: c.accent, fontSize: 11, fontWeight: "600" }}>
              {t(`결정 ${item.decisionCount}건`, `${item.decisionCount} ${item.decisionCount === 1 ? "decision" : "decisions"}`)}
            </Text>
          </View>
        )}
      </View>
      {(pulls.length > 0 || item.sessions.length > 0) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {pulls.map(pull => (
            <GitHubPullLink key={`${pull.repo}#${pull.number}`} repo={pull.repo} number={pull.number} theme={theme} />
          ))}
          {item.sessions.map(chip => {
            if (chip.remoteTarget) {
              return (
                <RemoteCandidateChip
                  key={chip.key}
                  chip={chip}
                  states={remoteSessionStates}
                  theme={theme}
                  onOpenHostSession={onOpenHostSession}
                />
              );
            }
            const open = chip.unavailable
              ? undefined
              : chip.remote
                ? (chip.serverId && onOpenHostSession ? () => onOpenHostSession(chip.serverId!, chip.id) : undefined)
                : (onOpen ? () => onOpen(chip.id) : undefined);
            const label = sessionChipLabel(chip, t);
            if (!open) {
              return <Text key={chip.key} style={{ color: c.foregroundMuted, fontSize: 12 }}>{label}</Text>;
            }
            return (
              <SessionChip
                key={chip.key}
                theme={theme}
                label={label}
                accessibilityLabel={t(`세션 열기 · ${chip.title}`, `Open session · ${chip.title}`)}
                onPress={open}
              />
            );
          })}
        </View>
      )}
      {canWriteTasks && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {item.task && onEditTask && (
            <Button
              theme={theme}
              label={t("편집", "Edit")}
              accessibilityLabel={t(`작업 편집 · ${item.task.key} ${item.title}`, `Edit task · ${item.task.key} ${item.title}`)}
              onPress={() => onEditTask(item.task!)}
            />
          )}
          {canAddSubtask && (
            <Button
              theme={theme}
              label={t("하위 작업 추가", "Add subtask")}
              accessibilityLabel={t(`하위 작업 추가 · ${item.task!.key}`, `Add subtask under ${item.task!.key}`)}
              onPress={() => onCreateSubtask!(item.task!)}
            />
          )}
          {!item.task && onCreateFromItem && (
            <Button
              theme={theme}
              label={t("task로 만들기", "Create task")}
              accessibilityLabel={t(`task로 만들기 · ${item.title}`, `Create task from ${item.title}`)}
              onPress={() => onCreateFromItem(item)}
            />
          )}
        </View>
      )}
      {!!item.children?.length && (
        <View style={{ marginLeft: 12, paddingLeft: 10, borderLeftWidth: 2, borderColor: c.border, gap: 6 }}>
          {item.children.map(child => (
            <WorkRow
              key={child.key}
              item={child}
              theme={theme}
              isChild
              onOpen={onOpen}
              onOpenHostSession={onOpenHostSession}
              remoteSessionStates={remoteSessionStates}
              onEditTask={onEditTask}
              onCreateSubtask={onCreateSubtask}
              onCreateFromItem={onCreateFromItem}
              canWriteTasks={canWriteTasks}
            />
          ))}
        </View>
      )}
    </View>
  );
}

function StatusSection({ group, theme, ...actions }: {
  group: WorkStatusGroup;
  theme: Theme;
} & RowActions) {
  const { t } = useBoardLanguage();
  const [expanded, setExpanded] = useState(group.defaultExpanded);
  const [limit, setLimit] = useState(INITIAL_GROUP_LIMIT);
  const c = theme.colors;
  const meta = WORK_STATUS_META[group.status];
  const label = t(...meta.label);

  return (
    <View style={{ padding: 10, borderRadius: 8, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, gap: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={t(`${label} ${group.items.length}건 · ${expanded ? "접기" : "펼치기"}`, `${label} ${group.items.length} · ${expanded ? "Collapse" : "Expand"}`)}
        onPress={() => setExpanded(open => !open)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: statusColor(group.status, theme) }} />
        <Text accessibilityRole="header" style={{ color: c.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>{label}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{group.items.length}</Text>
        <Text accessible={false} style={{ color: c.foregroundMuted }}>{expanded ? "▴" : "▾"}</Text>
      </Pressable>
      {expanded && (
        <>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t(...meta.description)}</Text>
          {group.items.slice(0, limit).map(item => (
            <WorkRow key={item.key} item={item} theme={theme} {...actions} />
          ))}
          {group.items.length > limit && (
            <Button
              theme={theme}
              label={t(`작업 ${group.items.length - limit}건 더 보기`, `Show ${group.items.length - limit} more`)}
              onPress={() => setLimit(n => n + LOAD_MORE_STEP)}
            />
          )}
        </>
      )}
    </View>
  );
}

export function WorkList({
  items,
  totalCount,
  filtered,
  theme,
  onNewTask,
  fileError,
  skippedCount = 0,
  canWriteTasks = false,
  ...actions
}: {
  items: readonly WorkItem[];
  totalCount: number;
  filtered: boolean;
  theme: Theme;
  onNewTask?: () => void;
  fileError?: TaskFileError;
  skippedCount?: number;
} & RowActions) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  if (totalCount === 0 && !canWriteTasks && !fileError && skippedCount === 0) return null;
  const groups = groupWorkItems(items);
  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Text accessibilityRole="header" style={{ color: c.foreground, fontSize: 17, fontWeight: "700", flex: 1 }}>
            {filtered
              ? t(`작업 · ${items.length}건 / 전체 ${totalCount}건`, `Work · ${items.length} of ${totalCount}`)
              : t(`작업 · ${totalCount}건`, `Work · ${totalCount}`)}
          </Text>
          {canWriteTasks && onNewTask && (
            <Button theme={theme} label={t("새 작업", "New task")} onPress={onNewTask} />
          )}
        </View>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {t(
            "저장된 작업과 아직 묶이지 않은 열린 PR, 배정 작업 세션, 최근 7일 병합 기록을 상태별로 보여 줍니다.",
            "Shows saved tasks alongside unlinked open pull requests, assigned work sessions, and merges from the last 7 days by status.",
          )}
        </Text>
      </View>
      {fileError && (
        <Text accessibilityLiveRegion="polite" style={{ color: c.statusWarning, fontSize: 12 }}>
          {t(...taskFileErrorText(fileError))}
        </Text>
      )}
      {!fileError && skippedCount > 0 && (
        <Text accessibilityLiveRegion="polite" style={{ color: c.statusWarning, fontSize: 12 }}>
          {t(
            `tasks.json에서 읽지 못한 항목 ${skippedCount}건을 건너뛰고 나머지를 표시합니다.`,
            `Skipped ${skippedCount} unreadable ${skippedCount === 1 ? "entry" : "entries"} in tasks.json and loaded the rest.`,
          )}
        </Text>
      )}
      {totalCount === 0 ? (
        <Text style={{ color: c.foregroundMuted }}>
          {t("저장된 작업이나 열린 PR이 없습니다. 새 작업을 만들어 시작할 수 있습니다.", "No saved tasks or open pull requests yet. Create a new task to get started.")}
        </Text>
      ) : filtered && items.length === 0 ? (
        <Text style={{ color: c.foregroundMuted }}>{t("선택한 프로젝트에 표시할 작업이 없습니다.", "No work items in the selected projects.")}</Text>
      ) : (
        <View style={{ gap: 8 }}>
          {groups.map(group => (
            <StatusSection
              key={group.status}
              group={group}
              theme={theme}
              canWriteTasks={canWriteTasks}
              {...actions}
            />
          ))}
        </View>
      )}
    </View>
  );
}

export function TaskImportSetting({
  candidates,
  disabled,
  theme,
  onImport,
}: {
  candidates: ImportOpenPullTasksInput["pulls"];
  disabled?: boolean;
  theme: Theme;
  onImport: (pulls: ImportOpenPullTasksInput["pulls"]) => Promise<ImportOpenPullTasksResult>;
}) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportOpenPullTasksResult | "error" | null>(null);

  async function run() {
    if (busy || disabled || !candidates.length) return;
    setBusy(true);
    setResult(null);
    try {
      const outcome = await onImport(candidates);
      setResult(outcome);
    } catch {
      setResult("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: 6, padding: 10, borderRadius: 8, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border }}>
      <Text style={{ color: c.foreground, fontWeight: "600" }}>{t("작업 목록 · 열린 PR 가져오기", "Tasks · Import open pull requests")}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {candidates.length > 0
          ? t(
            `아직 작업으로 저장되지 않은 열린 PR ${candidates.length}건을 한 번에 작업으로 만듭니다. 이미 연결된 PR은 건너뜁니다.`,
            `Create tasks for ${candidates.length} open ${candidates.length === 1 ? "pull request" : "pull requests"} not yet linked to a task. Already-linked pull requests are skipped.`,
          )
          : t("현재 열린 PR이 모두 작업에 연결되어 있거나 가져올 PR이 없습니다.", "All open pull requests are already linked to tasks, or none are open.")}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Button
          theme={theme}
          label={busy ? t("가져오는 중…", "Importing…") : t(`열린 PR 모두 가져오기 (${candidates.length})`, `Import all open PRs (${candidates.length})`)}
          disabled={busy || disabled || candidates.length === 0}
          onPress={() => void run()}
        />
      </View>
      {result === "error" && (
        <Text accessibilityLiveRegion="polite" style={{ color: c.statusWarning, fontSize: 12 }}>
          {t("열린 PR을 가져오지 못했습니다. 호스트 연결을 확인해 주세요.", "Could not import open pull requests. Check the host connection.")}
        </Text>
      )}
      {result && result !== "error" && (
        <Text accessibilityLiveRegion="polite" style={{ color: result.ok ? c.statusSuccess : c.statusWarning, fontSize: 12 }}>
          {result.ok
            ? t(
              `작업 ${result.created.length}건을 만들었습니다${result.skippedExisting > 0 ? ` (이미 연결된 ${result.skippedExisting}건 건너뜀)` : ""}.`,
              `Created ${result.created.length} ${result.created.length === 1 ? "task" : "tasks"}${result.skippedExisting > 0 ? ` (skipped ${result.skippedExisting} already linked)` : ""}.`,
            )
            : result.error === "limit-reached"
              ? t(`작업 상한에 도달해 ${result.created.length}건만 저장했습니다.`, `Reached the task limit after creating ${result.created.length} tasks.`)
              : t("tasks.json에 저장할 수 없어 가져오기를 완료하지 못했습니다.", "Could not write to tasks.json.")}
        </Text>
      )}
    </View>
  );
}
