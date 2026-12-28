import type { IncidentV2 } from "@shared/contracts";
import { ArrowUpRight, Check } from "lucide-react";
import { formatDurationMinutes, formatFullDateTime } from "../lib/metrics";

interface IncidentTimelineProps {
  incidents: IncidentV2[];
  issuesUrl: string;
}

export function IncidentTimeline({ incidents, issuesUrl }: IncidentTimelineProps) {
  return (
    <section aria-label="事件与故障记录">
      <div className="incidents-head">
        <div>
          <h2 className="incidents-title">事件与故障时间线</h2>
          <p className="incidents-sub">
            汇总服务中断、性能下降与恢复记录，异常确认与恢复时间均以真实探测日志为准。
          </p>
        </div>
        <a
          className="btn btn-secondary"
          href={issuesUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          查看 GitHub Issues
          <ArrowUpRight size={14} />
        </a>
      </div>

      {incidents.length === 0 ? (
        <div className="empty-card">
          <div className="empty-icon" aria-hidden="true">
            <Check size={22} strokeWidth={2.2} />
          </div>
          <p className="empty-title">近期无故障或维护事件</p>
          <p className="empty-sub">
            当前所有已监控服务保持稳定运行，后续若触发故障确认将在此展示完整时间线。
          </p>
          <a
            className="btn btn-secondary"
            href={issuesUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            前往 GitHub Issues 订阅通知
            <ArrowUpRight size={14} />
          </a>
        </div>
      ) : (
        <div className="timeline-list">
          {incidents.map((item) => {
            const isOpen = item.state === "open";
            const duration = formatDurationMinutes(item.createdAt, item.closedAt);
            return (
              <article key={item.number} className="incident-card">
                <div className="incident-card-head">
                  <h3 className="incident-card-title">
                    #{item.number} {item.title}
                  </h3>
                  <span className={`status-indicator ${isOpen ? "is-down" : "is-up"}`}>
                    <span className="status-dot" />
                    <span>{isOpen ? "处理中" : "已恢复"}</span>
                  </span>
                </div>
                <div className="incident-meta metric">
                  开始：{formatFullDateTime(item.createdAt)}
                  {item.closedAt ? ` · 恢复：${formatFullDateTime(item.closedAt)}` : ""}
                  {" · "}持续 {duration} · {item.comments} 条更新
                </div>
                {item.bodyPreview && <p className="incident-body">{item.bodyPreview}</p>}
                <a
                  className="btn btn-secondary"
                  href={item.htmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  在 GitHub 查看完整记录
                  <ArrowUpRight size={14} />
                </a>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
