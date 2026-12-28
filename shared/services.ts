export interface ServicePresentationMeta {
  groupId: "core" | "apps" | "tools" | "other";
  groupLabel: string;
  description: string;
  iconFit: "cover" | "contain";
}

export const SERVICE_META: Record<string, ServicePresentationMeta> = {
  "home-lab": {
    groupId: "core",
    groupLabel: "核心服务",
    description: "个人数字中枢与全站导航入口",
    iconFit: "contain",
  },
  paperless: {
    groupId: "core",
    groupLabel: "核心服务",
    description: "学术文献归档、检索与分享系统",
    iconFit: "contain",
  },
  "ai-leader": {
    groupId: "core",
    groupLabel: "核心服务",
    description: "个人技术博客与文章归档站点",
    iconFit: "cover",
  },
  "cloud-mail": {
    groupId: "apps",
    groupLabel: "应用与媒体",
    description: "自建域名邮箱收发与路由服务",
    iconFit: "contain",
  },
  emby: {
    groupId: "apps",
    groupLabel: "应用与媒体",
    description: "个人媒体库与在线影音门户",
    iconFit: "contain",
  },
  "github-radar": {
    groupId: "apps",
    groupLabel: "应用与媒体",
    description: "AI 开源项目趋势雷达与每日摘要",
    iconFit: "contain",
  },
  "it-tools": {
    groupId: "tools",
    groupLabel: "开发工具",
    description: "常用开发者编码与格式转换工具集",
    iconFit: "contain",
  },
  "omni-tools": {
    groupId: "tools",
    groupLabel: "开发工具",
    description: "轻量级纯前端多合一效率工具箱",
    iconFit: "contain",
  },
  "json-crack": {
    groupId: "tools",
    groupLabel: "开发工具",
    description: "JSON 结构可视化图谱与解析工具",
    iconFit: "cover",
  },
};

export const GROUP_ORDER = ["all", "core", "apps", "tools", "other"] as const;

export const PERIOD_CONFIG = [
  { key: "day", shortLabel: "24h", label: "24 小时", buckets: 24, bucketLabel: "每柱 1 小时" },
  { key: "week", shortLabel: "7d", label: "7 天", buckets: 28, bucketLabel: "每柱 6 小时" },
  { key: "month", shortLabel: "30d", label: "30 天", buckets: 30, bucketLabel: "每柱 1 天" },
  { key: "year", shortLabel: "1y", label: "1 年", buckets: 52, bucketLabel: "每柱约 1 周" },
  { key: "all", shortLabel: "全部", label: "全部", buckets: 30, bucketLabel: "按监控跨度等分" },
] as const;

export function getServicePresentationMeta(slug: string, fallbackHost = ""): ServicePresentationMeta {
  return (
    SERVICE_META[slug] || {
      groupId: "other",
      groupLabel: "其他服务",
      description: fallbackHost || slug,
      iconFit: "contain",
    }
  );
}
