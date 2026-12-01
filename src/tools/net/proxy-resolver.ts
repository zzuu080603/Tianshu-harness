/**
 * 统一 proxy 解析组件。
 *
 * 优先级（高 → 低）：config.network.proxy > HTTPS_PROXY/HTTP_PROXY 环境变量 > 直连。
 * NO_PROXY 匹配的域名与本机回环地址始终直连，无论 proxy 来自 config 还是环境变量。
 *
 * 抽取自 `src/tui/updater.ts` 的 `proxyForUrl` + `shouldBypassProxy`，扩展支持
 * config 注入，供 http-fetch / updater / 未来统一网络层复用。
 */

import { isIP } from 'node:net'

export interface ProxyResolverOptions {
  /** config.network.proxy 显式配置（优先于环境变量）。 */
  proxyUrl?: string
  /** config.network.noProxy（逗号分隔，支持 * / . 前缀 / 精确匹配）。 */
  noProxy?: string
}

import { execSync } from 'node:child_process'
import { normalizeHttpProxyUrl } from './proxy-url.js'

function envCaseInsensitive(key: string): string | undefined {
  return process.env[key] ?? process.env[key.toLowerCase()]
}

/** Read Windows system proxy from registry (HKCU Internet Settings).
 *  Returns undefined on non-Windows or when no proxy is configured.
 *  Normalized to a full URL (http://host:port) for ProxyAgent compatibility. */
function readWindowsSystemProxy(): string | undefined {
  if (process.platform !== 'win32') return undefined
  try {
    // 先查 ProxyEnable —— 代理已禁用（0x0 或不存在）直接返回 undefined。
    // 必须在 ProxyServer 之前：注册表里 ProxyServer 键即使代理禁用也常残留
    // （Windows 关代理时只翻 ProxyEnable，不清 ProxyServer），先读 ProxyServer
    // 会让禁用代理的用户被强制走残留的代理地址。
    const enable = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable 2>nul',
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    )
    if (!/0x1/.test(enable)) return undefined

    // 代理已启用 —— 读 ProxyServer 拿地址
    const stdout = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer 2>nul',
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    )
    return parseWindowsProxyOutput(enable, stdout)
  } catch {
    // reg query fails when the key doesn't exist — no proxy configured
  }
  return undefined
}

/**
 * Read macOS system proxy via `scutil --proxy`.
 * Returns undefined on non-macOS or when no HTTP/HTTPS proxy is enabled.
 * HTTPS 优先（与 normalizeProxyUrl 语义一致——出站多为 https）。
 *
 * scutil 输出形如（非 JSON，嵌套字典文本）：
 *   HTTPEnable : 1
 *   HTTPPort : 7890
 *   HTTPProxy : 127.0.0.1
 *   HTTPSEnable : 1
 *   HTTPSPort : 7890
 *   HTTPSProxy : 127.0.0.1
 *   ProxyAutoConfigEnable : 0   ← PAC，启用时我们不处理（需取 PAC URL 解析 JS）
 *   ExceptionsList : <array> { 0 : *.local ... }   ← 等价 NO_PROXY，这里不读（环境变量/config 已覆盖）
 */
function readMacosSystemProxy(): string | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    const stdout = execSync('scutil --proxy', {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    })
    return parseScutilProxy(stdout)
  } catch {
    // scutil 缺失或超时 —— 视为无系统代理，回退到环境变量/直连
  }
  return undefined
}

/**
 * 从 scutil --proxy 输出解析代理 URL。抽成纯函数便于单测（避免 mock child_process）。
 *
 * 优先级：HTTPS（启用且配置了 host+port）> HTTP。SOCKS 不处理（undici ProxyAgent
 * 仅支持 HTTP CONNECT 隧道，SOCKS 需另引 socks-proxy-agent，不在本层范围）。
 * PAC（ProxyAutoConfigEnable=1）不处理 —— 需取 PAC URL 并执行其中 JS，复杂度高，
 * 配 PAC 的用户应自行设 HTTPS_PROXY 环境变量。
 */
export function parseScutilProxy(stdout: string): string | undefined {
  const get = (key: string): string | undefined => {
    const m = stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)`, 'm'))
    return m?.[1]
  }
  // HTTPS 优先
  const httpsHost = get('HTTPSProxy')
  const httpsPort = get('HTTPSPort')
  const httpsEnable = get('HTTPSEnable')
  if (httpsEnable === '1' && httpsHost && httpsPort) {
    return `http://${httpsHost}:${httpsPort}`
  }
  // 回退 HTTP
  const httpHost = get('HTTPProxy')
  const httpPort = get('HTTPPort')
  const httpEnable = get('HTTPEnable')
  if (httpEnable === '1' && httpHost && httpPort) {
    return `http://${httpHost}:${httpPort}`
  }
  return undefined
}

/**
 * 从 reg query 的 ProxyEnable / ProxyServer 两段输出解析代理 URL。
 * 抽成纯函数便于单测——避免 mock child_process（Node 24 内置模块属性
 * 不可配置，mock.method 会抛 Cannot redefine property）。
 *
 * ProxyEnable 输出形如 "    ProxyEnable    REG_DWORD    0x1"，
 * ProxyServer 输出形如 "    ProxyServer    REG_SZ    host:port"。
 */
export function parseWindowsProxyOutput(enableStdout: string, serverStdout: string): string | undefined {
  // 代理未启用（0x0 或非 0x1）—— 即使 ProxyServer 残留也不返回
  if (!/0x1/.test(enableStdout)) return undefined
  const match = serverStdout.match(/REG_SZ\s+(.+)/)
  if (match?.[1]) return normalizeProxyUrl(match[1].trim())
  return undefined
}

/** Ensure a proxy URL has a protocol prefix. Windows registry stores proxy as
 *  "host:port" (no scheme), but undici ProxyAgent requires "http://host:port".
 *  Also handles the "http=host;https=host" multi-protocol format——优先取 https，
 *  因为绝大多数出站流量（API 调用、更新检查）走 https，http 代理端口常不监听 TLS。 */
function normalizeProxyUrl(raw: string): string | undefined {
  // Format: "http=host:port;https=host:port" — 两轮扫描，优先 https
  if (raw.includes('=')) {
    const parts = raw.split(';')
    for (const want of ['https', 'http']) {
      for (const part of parts) {
        const m = part.match(/^(https?)=(.+)/i)
        if (m && m[1]!.toLowerCase() === want) return normalizeProxyUrl(m[2]!.trim())
      }
    }
    return undefined
  }
  // Bare "host:port" → add http:// prefix
  if (/^https?:\/\//i.test(raw)) return raw
  return `http://${raw}`
}

/**
 * hostname 是否命中 NO_PROXY 绕过列表。
 *
 * 匹配规则（与 curl/wget 语义对齐）：
 *  - `*` 绕过所有
 *  - 精确域名匹配（大小写不敏感）
 *  - `.example.com` 后缀匹配：`api.example.com` 和 `example.com` 都命中
 */
function splitHostPort(entry: string): { name: string; port: number } | undefined {
  if (entry.startsWith('[') || entry.includes('://')) return undefined
  const index = entry.lastIndexOf(':')
  if (index <= 0) return undefined
  const name = entry.slice(0, index)
  if (!name || name.includes(':')) return undefined
  const port = Number(entry.slice(index + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { name, port }
}

function ipv4ToInt(value: string): number | undefined {
  const parts = value.split('.')
  if (parts.length !== 4) return undefined
  let result = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet > 255) return undefined
    result = (result * 256 + octet) >>> 0
  }
  return result >>> 0
}

/** Returns undefined when the entry is not an IPv4 CIDR, so callers keep looking. */
function ipv4CidrMatch(host: string, entry: string): boolean | undefined {
  const [network, bitsRaw] = entry.split('/')
  if (!network || bitsRaw === undefined || !/^\d{1,2}$/.test(bitsRaw)) return undefined
  const bits = Number(bitsRaw)
  if (bits > 32) return undefined
  const base = ipv4ToInt(network)
  const target = ipv4ToInt(host)
  if (base === undefined || target === undefined) return undefined
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return ((base & mask) >>> 0) === ((target & mask) >>> 0)
}

/** Entry forms: `*`, `host`, `.domain`, `host:port`, IPv4 CIDR (`10.0.0.0/8`). */
function matchesBypassEntry(hostname: string, entry: string, port?: number): boolean {
  const p = entry.trim().toLowerCase()
  if (!p) return false
  if (p === '*') return true
  const hostPort = splitHostPort(p)
  if (hostPort) {
    return (
      port === hostPort.port
      && (hostname === hostPort.name
        || (hostPort.name.startsWith('.')
          && (hostname === hostPort.name.slice(1) || hostname.endsWith(hostPort.name))))
    )
  }
  const cidr = ipv4CidrMatch(hostname, p)
  if (cidr !== undefined) return cidr
  return hostname === p || (p.startsWith('.') && (hostname === p.slice(1) || hostname.endsWith(p)))
}

/**
 * hostname 是否命中 NO_PROXY 绕过列表。
 *
 * 列表来源叠加生效：`config.network.noProxy` 与 `NO_PROXY` 环境变量取并集
 * （与桌面端 Rust 侧一致；任一侧写了 bypass 都不该被另一侧覆盖）。
 *
 * 匹配规则（与 curl/wget 语义对齐）：
 *  - `*` 绕过所有
 *  - 精确域名匹配（大小写不敏感）
 *  - `.example.com` 后缀匹配：`api.example.com` 和 `example.com` 都命中
 *  - `host:port` 仅在该端口上命中
 *  - IPv4 CIDR（`10.0.0.0/8`），IPv6 网段暂不支持
 */
export function shouldBypassProxy(hostname: string, noProxy?: string, port?: number): boolean {
  const lists = [noProxy?.trim(), envCaseInsensitive('NO_PROXY')?.trim()]
    .filter((list): list is string => !!list)
  if (!lists.length) return false
  const host = hostname.toLowerCase()
  return lists.some(list => list.split(',').some(entry => matchesBypassEntry(host, entry, port)))
}

export function effectiveUrlPort(url: URL): number | undefined {
  if (url.port) return Number(url.port)
  if (url.protocol === 'https:') return 443
  if (url.protocol === 'http:') return 80
  return undefined
}

/**
 * 本机回环地址（localhost / 127.0.0.0/8 / ::1）永远直连。
 *
 * 代理（无论 config、环境变量还是 OS 系统代理）既无法访问调用方本机的服务，
 * 也不该看到发往本机的明文请求（本地模型服务通常是 http，请求里带 API key、
 * 提示词与代码）。远程 https 目标不受影响，照常走代理。
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  const v = isIP(h)
  if (v === 4) return h.startsWith('127.')
  if (v === 6) {
    if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
    if (m?.[1]) return m[1].startsWith('127.')
    const hex = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(h)
    return hex?.[1] !== undefined && (parseInt(hex[1], 16) >> 8) === 127
  }
  return false
}

/**
 * 解析某个 URL 应该走哪个代理。
 *
 * @returns proxy URL 字符串，或 `undefined`（直连）。
 *
 * 优先级：
 *   1. `opts.proxyUrl`（config.network.proxy）—— 设了就用，不再读环境变量
 *   2. 环境变量 HTTPS_PROXY / HTTP_PROXY（按 URL 协议选择，大小写不敏感）
 *   3. undefined（直连）
 *
 * NO_PROXY 命中时一律返回 undefined，无论 proxy 来源。
 */
export function resolveProxyForUrl(url: string, opts?: ProxyResolverOptions): string | undefined {
  const proxy = resolveRawProxyForUrl(url, opts)
  return proxy ? normalizeHttpProxyUrl(proxy) : undefined
}

function resolveRawProxyForUrl(url: string, opts?: ProxyResolverOptions): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  // 本机地址优先于一切代理来源（config / env / OS），见 isLoopbackHost
  if (isLoopbackHost(parsed.hostname)) return undefined
  if (shouldBypassProxy(parsed.hostname, opts?.noProxy, effectiveUrlPort(parsed))) return undefined

  // config 显式配置优先
  if (opts?.proxyUrl) return opts.proxyUrl

  // RIVET_NO_SYSTEM_PROXY=1：禁用 OS 级系统代理回退（Windows 注册表 / macOS
  // scutil）——CI/沙箱/测试需要确定性直连，或用户显式绕过系统代理时使用。
  const systemProxy = (): string | undefined =>
    process.env.RIVET_NO_SYSTEM_PROXY === '1' ? undefined : readWindowsSystemProxy() ?? readMacosSystemProxy()

  // 回退到环境变量
  if (parsed.protocol === 'https:') {
    return envCaseInsensitive('HTTPS_PROXY') ?? envCaseInsensitive('HTTP_PROXY') ?? systemProxy()
  }
  if (parsed.protocol === 'http:') {
    return envCaseInsensitive('HTTP_PROXY') ?? envCaseInsensitive('HTTPS_PROXY') ?? systemProxy()
  }
  // Non-HTTP protocols: try generic proxy env vars then OS fallbacks
  return systemProxy()
}
