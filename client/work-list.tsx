import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { WORK_STATUS_META, type WorkStatus } from "../shared/work-status";
import { Button, SessionChip, type Theme } from "./controls";
import { GitHubPullLink } from "./github-pull-link";
import { useBoardLanguage, type Translate } from "./language";
import { findRemoteWorkSessionState, type WorkSessionHost, type WorkSessionStates } from "./tracked-session-targets";
import { groupWorkItems, resolveWorkSessionChip, type WorkItem, type WorkSessionChip, type WorkStatusGroup } from "./work-items";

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
  const stateLabel = chip.state === "running"
    ? t("진행 중", "Running")
    : chip.state === "human"
      ? t("결정 대기", "Waiting")
      : chip.state === "error"
        ? t("오류", "Error")
        : chip.state === "closed"
          ? t("대화 종료", "Closed")
          : chip.state === "idle"
            ? t("대기", "Idle")
            : null;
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

function WorkRow({ item, theme, onOpen, onOpenHostSession, remoteSessionStates }: {
  item: WorkItem;
  theme: Theme;
  onOpen?: (id: string) => void;
  onOpenHostSession?: (serverId: string, agentId: string) => void;
  remoteSessionStates?: WorkSessionStates;
}) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  return (
    <View style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, gap: 6 }}>
      <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>{item.title}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {[item.projectLabel, t(...item.reason)].filter(Boolean).join(" · ")}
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
      {(item.pull || item.sessions.length > 0) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {item.pull && <GitHubPullLink repo={item.pull.repo} number={item.pull.number} theme={theme} />}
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
            const open = chip.remote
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
    </View>
  );
}

function StatusSection({ group, theme, onOpen, onOpenHostSession, remoteSessionStates }: {
  group: WorkStatusGroup;
  theme: Theme;
  onOpen?: (id: string) => void;
  onOpenHostSession?: (serverId: string, agentId: string) => void;
  remoteSessionStates?: WorkSessionStates;
}) {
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
            <WorkRow key={item.key} item={item} theme={theme} onOpen={onOpen} onOpenHostSession={onOpenHostSession} remoteSessionStates={remoteSessionStates} />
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

export function WorkList({ items, totalCount, filtered, theme, onOpen, onOpenHostSession, remoteSessionStates }: {
  items: readonly WorkItem[];
  totalCount: number;
  filtered: boolean;
  theme: Theme;
  onOpen?: (id: string) => void;
  onOpenHostSession?: (serverId: string, agentId: string) => void;
  remoteSessionStates?: WorkSessionStates;
}) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  if (totalCount === 0) return null;
  const groups = groupWorkItems(items);
  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 4 }}>
        <Text accessibilityRole="header" style={{ color: c.foreground, fontSize: 17, fontWeight: "700" }}>
          {filtered
            ? t(`작업 미리보기 · ${items.length}건 / 전체 ${totalCount}건`, `Work preview · ${items.length} of ${totalCount}`)
            : t(`작업 미리보기 · ${totalCount}건`, `Work preview · ${totalCount}`)}
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {t(
            "열린 PR, 배정된 작업 세션, 최근 7일 병합 기록을 상태별로 묶어 보여 줍니다. PR이 없는 일반 세션은 아래 세션 진행에 있습니다.",
            "Groups open pull requests, assigned work sessions, and merges from the last 7 days by status. Other sessions without a pull request stay in Session progress below.",
          )}
        </Text>
      </View>
      {filtered && items.length === 0 ? (
        <Text style={{ color: c.foregroundMuted }}>{t("선택한 프로젝트에 표시할 작업이 없습니다.", "No work items in the selected projects.")}</Text>
      ) : (
        <View style={{ gap: 8 }}>
          {groups.map(group => (
            <StatusSection
              key={group.status}
              group={group}
              theme={theme}
              onOpen={onOpen}
              onOpenHostSession={onOpenHostSession}
              remoteSessionStates={remoteSessionStates}
            />
          ))}
        </View>
      )}
    </View>
  );
}
