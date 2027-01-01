/**
 * 聊天模块 ↔ 像行为模块 通信契约（v1）。
 *
 * ★ 这是两个模块之间**唯一**允许的通信方式：请求/结果都是可 JSON 序列化的
 *   纯数据，任何一方重写（甚至换语言、拆进程、拿走单独部署）都不影响契约。
 *   传输方式（本进程直调 / HTTP / 队列）由宿主选择，线格式永远是这份 JSON。
 */
export interface ReplyRequest {
  type: "reply.request";
  id: string;
  avatarId: string;
  personaId: string;
  conversationId: string;
  text: string;
  contactId: string;
  clientId: string | null;
  /** 可选：宿主侧消息 id / 召回截止时间 / 图片 dataURL / 模型输入文本 / 抽取输入 */
  messageId?: string | null;
  recallBeforeAt?: number | null;
  images?: string[];
  modelText?: string | null;
  extractInput?: string | null;
  /** 群聊：发言者上下文（会话由 agent 侧按群会话构造） */
  groupSpeaker?: {
    contactId: string;
    userParticipantId: string;
    label: string;
    participantNames?: Record<string, string>;
  } | null;
  /** 群聊连发保护：消息仍要送达/记账，但这一轮不要回复（硬停） */
  forceSilent?: boolean;
}

/** 像的这条发言已经真正写进聊天库：通知像模块记账（状态 / 驱动力 / 自身记忆）。 */
export interface DeliveredNotice {
  type: "delivered.notice";
  id: string;
  avatarId: string;
  personaId: string;
  conversationId: string;
  contactId: string;
  messageId: string;
  text: string;
  groupSpeaker?: {
    contactId: string;
    userParticipantId: string;
    label: string;
    participantNames?: Record<string, string>;
  } | null;
}

export interface DeliveredResult {
  type: "delivered.result";
  id: string;
  ok: boolean;
  error: string | null;
}

/** 图片消息：聊天侧已把附件落盘并写入聊天库，其余全部交给像行为模块。 */
export interface ImageRequest {
  type: "image.request";
  id: string;
  avatarId: string;
  personaId: string;
  conversationId: string;
  contactId: string;
  clientId: string | null;
  messageId: string;
  createdAt: number;
  text: string;
  image: { dataUrl: string; mime: string; name: string; path: string };
}

export interface ImageResult {
  type: "image.result";
  id: string;
  ok: boolean;
  messages: string[];
  error: string | null;
  silent?: boolean;
}

export interface ReplyResult {
  type: "reply.result";
  id: string;
  ok: boolean;
  messages: string[];
  error: string | null;
  /** 像选择了不回复（沉默是合法结局，不是出错） */
  silent?: boolean;
  /** 当前精力（聊天侧做打字节奏的延迟用；属于展示层信息） */
  energy?: number;
}

export interface StatusRequest {
  type: "status.request";
  id: string;
  avatarId: string;
}

export interface StatusResult {
  type: "status.result";
  id: string;
  busy: boolean;
}

export interface ContractError {
  type: "error";
  id: string | null;
  message: string;
}

export type ContractMessage =
  | ReplyRequest
  | ReplyResult
  | DeliveredNotice
  | DeliveredResult
  | StatusRequest
  | StatusResult
  | ImageRequest
  | ImageResult
  | ContractError;

export function newId(): string {
  return crypto.randomUUID();
}

/** 线格式：JSON 字符串。两端收发都走它，禁止直接传对象引用。 */
export function encode(message: ContractMessage): string {
  return JSON.stringify(message);
}

export function decode(raw: string): ContractMessage {
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null) throw new Error("契约消息必须是 JSON 对象");
  const message = parsed as { type?: unknown };
  switch (message.type) {
    case "reply.request":
    case "reply.result":
    case "delivered.notice":
    case "delivered.result":
    case "status.request":
    case "status.result":
    case "image.request":
    case "image.result":
    case "error":
      return parsed as ContractMessage;
    default:
      throw new Error(`未知的契约消息类型：${String(message.type)}`);
  }
}

/** 本进程适配器：调用方只看到字节，被调用方也只收到字节（JSON 往返），
 *  与未来的 HTTP/进程间传输完全同构。 */
export type AgentPort = {
  handle(raw: string): Promise<string>;
};

export function inProcessPort(handler: (message: ContractMessage) => Promise<ContractMessage>): AgentPort {
  return {
    async handle(raw: string): Promise<string> {
      const request = decode(raw);
      const result = await handler(request);
      return encode(result);
    },
  };
}
