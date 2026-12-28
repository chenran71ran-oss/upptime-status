import type { IncidentV2 } from "@shared/contracts";
import { Check } from "lucide-react";
import {
  formatDurationMinutes,
  formatShortDateTime,
  incidentTitle,
  sanitizeIncidentSummary,
} from "../lib/metrics";

interface IncidentTimelineProps {
  incidents: IncidentV2[];
}

export function IncidentTimeline({ incidents }: IncidentTimelineProps) {
  return (
    <section aria-label="事件与故障记录">
      <h1 className="sr-only">事件记录</h1>
      {incidents.length === 0 ? (
        <div className="empty-card">
          <div className="empty-icon" aria-hidden="true">
            <Check size={22} strokeWidth={2.2} />
          </div>
          <p className="empty-title">近期无故障或维护事件</p>
        </div>
      ) : (
        <div className="timeline-list">
          {incidents.map((item) => {
            const isOpen = item.state === "open";
            const duration = formatDurationMinutes(item.createdAt, item.closedAt);
            const summary = sanitizeIncidentSummary(item.bodyPreview);
            return (
              <article key={item.number} className="incident-card">
                <div className="incident-card-head">
                  <h2 className="incident-card-title">{incidentTitle(item.title)}</h2>
                  <span className={`status-indicator ${isOpen ? "is-down" : "is-up"}`}>
                    <span className="status-dot" />
                    <span>{isOpen ? "处理中" : "已恢复"}</span>
                  </span>
                </div>
                <div className="incident-meta metric">
                  {item.closedAt ? (
                    <span>
                      {formatShortDateTime(item.createdAt)} – {formatShortDateTime(item.closedAt)}
                    </span>
                  ) : (
                    <span>开始时间：{formatShortDateTime(item.createdAt)}</span>
                  )}
                  <span> · 持续时间：{duration}</span>
                </div>
                {summary && <p className="incident-summary">{summary}</p>}
                {item.htmlUrl && (
                  <a
                    className="btn btn-secondary"
                    href={item.htmlUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    查看事件详情
                  </a>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
