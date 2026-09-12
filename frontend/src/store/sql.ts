import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export interface SQLTable {
  name: string
  columns: { name: string; type: string; pk?: boolean; fk?: string }[]
  rowCount: number
}

export interface QueryPlan {
  operation: string
  table?: string
  cost: number
  rows: number
  children: QueryPlan[]
  index?: string
  filter?: string
}

export interface ParsedQuery {
  type: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE' | 'UNKNOWN'
  tables: string[]
  columns: string[]
  joins: { type: string; table: string; condition: string }[]
  whereConditions: string[]
  orderBy: string[]
  groupBy: string[]
  limit?: number
  complexity: number
  suggestions: string[]
  estimatedCost: number
}

const SCHEMA: SQLTable[] = [
  { name: 'users', rowCount: 50000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'username', type: 'VARCHAR(50)' },
    { name: 'email', type: 'VARCHAR(100)' }, { name: 'created_at', type: 'TIMESTAMP' },
    { name: 'status', type: 'ENUM' }
  ]},
  { name: 'orders', rowCount: 200000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'user_id', type: 'INT', fk: 'users.id' },
    { name: 'product_id', type: 'INT', fk: 'products.id' }, { name: 'amount', type: 'DECIMAL' },
    { name: 'status', type: 'VARCHAR(20)' }, { name: 'created_at', type: 'TIMESTAMP' }
  ]},
  { name: 'products', rowCount: 10000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'name', type: 'VARCHAR(200)' },
    { name: 'price', type: 'DECIMAL' }, { name: 'category_id', type: 'INT', fk: 'categories.id' },
    { name: 'stock', type: 'INT' }
  ]},
  { name: 'categories', rowCount: 100, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'name', type: 'VARCHAR(50)' },
    { name: 'parent_id', type: 'INT' }
  ]},
]

export function parseSQL(sql: string): ParsedQuery {
  const up = sql.toUpperCase().trim()
  const type = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE'].find(t => up.startsWith(t)) as ParsedQuery['type'] || 'UNKNOWN'
  const tables = Array.from(sql.matchAll(/(?:FROM|JOIN|INTO|UPDATE)\s+([a-zA-Z_]\w*)/gi)).map(m => m[1].toLowerCase())
  const columns = type === 'SELECT' ? (sql.match(/SELECT\s+([\s\S]*?)\s+FROM/i)?.[1]?.split(',').map(s => s.trim()).filter(Boolean) || []) : []
  const joins = Array.from(sql.matchAll(/(LEFT|RIGHT|INNER|OUTER|CROSS|FULL)?\s*JOIN\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?[a-zA-Z_]\w*)?\s+ON\s+([\s\S]*?)(?=\s+(?:(?:LEFT|RIGHT|INNER|OUTER|CROSS|FULL)\s+)?JOIN|\s+WHERE|\s+GROUP\s+BY|\s+ORDER\s+BY|\s+LIMIT|$)/gi)).map(m => ({ type: (m[1] || 'INNER').trim(), table: m[2], condition: m[3].trim() }))
  const whereMatch = sql.match(/WHERE\s+([\s\S]*?)(?:\s+GROUP\s+BY|\s+ORDER\s+BY|\s+LIMIT|$)/i)
  const whereConditions = whereMatch ? whereMatch[1].split(/\s+AND\s+|\s+OR\s+/i).map(s => s.trim()).filter(Boolean) : []
  const orderBy = sql.match(/ORDER\s+BY\s+([\s\S]*?)(?:\s+LIMIT|$)/i)?.[1]?.split(',').map(s => s.trim().replace(/;+$/, '')).filter(Boolean) || []
  const groupBy = sql.match(/GROUP\s+BY\s+([\s\S]*?)(?:\s+HAVING|\s+ORDER\s+BY|\s+LIMIT|$)/i)?.[1]?.split(',').map(s => s.trim().replace(/;+$/, '')).filter(Boolean) || []
  const limitMatch = sql.match(/LIMIT\s+(\d+)/i)
  const limit = limitMatch ? parseInt(limitMatch[1]) : undefined

  const complexity = tables.length + joins.length * 2 + whereConditions.length + orderBy.length + (sql.includes('DISTINCT') ? 3 : 0) + (sql.includes('HAVING') ? 2 : 0)
  const estimatedCost = tables.reduce((sum, t) => { const tbl = SCHEMA.find(s => s.name === t); return sum + (tbl?.rowCount || 1000) }, 0) * (joins.length + 1) / (limit || 100)

  const suggestions: string[] = []
  if (joins.length > 3) suggestions.push('连接表过多（>3），考虑分解查询')
  if (!whereConditions.length && type === 'SELECT') suggestions.push('无 WHERE 条件，将扫描全表')
  if (sql.includes('SELECT *')) suggestions.push('避免 SELECT *，明确指定列名')
  if (sql.toUpperCase().includes("LIKE '%")) suggestions.push("前缀通配符 LIKE '%...' 无法使用索引")
  if (!limit && type === 'SELECT') suggestions.push('建议添加 LIMIT 限制结果集大小')

  return { type, tables, columns, joins, whereConditions, orderBy, groupBy, limit, complexity, suggestions, estimatedCost: Math.round(estimatedCost) }
}

function buildPlan(parsed: ParsedQuery): QueryPlan {
  if (parsed.tables.length === 0) return { operation: 'EMPTY', cost: 0, rows: 0, children: [] }
  const tableScans: QueryPlan[] = parsed.tables.map(t => {
    const tbl = SCHEMA.find(s => s.name === t)
    return { operation: parsed.whereConditions.length > 0 ? 'Index Scan' : 'Seq Scan', table: t, cost: (tbl?.rowCount || 1000) * 0.01, rows: Math.round((tbl?.rowCount || 1000) * (parsed.whereConditions.length > 0 ? 0.1 : 1)), children: [], index: parsed.whereConditions.length > 0 ? 'idx_' + t + '_id' : undefined }
  })
  if (tableScans.length === 1) {
    const root: QueryPlan = { operation: 'Sort', cost: tableScans[0].cost * 1.2, rows: tableScans[0].rows, children: [tableScans[0]] }
    return root
  }
  const join: QueryPlan = { operation: 'Hash Join', cost: tableScans.reduce((s, n) => s + n.cost, 0) * 1.5, rows: Math.round(tableScans[0].rows * 0.5), children: tableScans, filter: parsed.joins[0]?.condition }
  return { operation: parsed.orderBy.length ? 'Sort' : 'Result', cost: join.cost * 1.1, rows: join.rows, children: [join] }
}

// ---------- 业务视角解读：把表、字段、过滤条件翻译成大白话 ----------

export interface BizView {
  /** 一句话总结这条查询在做什么 */
  summary: string
  /** 涉及的数据表 */
  tables: { name: string; label: string; desc: string; rowCount?: number }[]
  /** 查出来的信息 */
  fields: { raw: string; text: string }[]
  /** 筛选条件 */
  filters: { raw: string; text: string }[]
  /** 表之间的关联 */
  joins: { raw: string; text: string }[]
  /** 分组 / 排序 / 条数限制等其他说明 */
  extras: string[]
}

/** 表名的业务化说明 */
const TABLE_BIZ: Record<string, { label: string; desc: string }> = {
  users: { label: '用户表', desc: '平台注册用户的账号资料' },
  orders: { label: '订单表', desc: '用户下单产生的交易记录' },
  products: { label: '商品表', desc: '平台在售商品的资料' },
  categories: { label: '分类表', desc: '商品的分类目录（支持多级分类）' },
}

/** 字段名的业务化叫法（按表区分：同名字段在不同表里含义不同） */
const COLUMN_BIZ: Record<string, Record<string, string>> = {
  users: { id: '用户ID', username: '用户名', email: '邮箱', created_at: '注册时间', status: '账号状态' },
  orders: { id: '订单ID', user_id: '下单用户', product_id: '所购商品', amount: '订单金额', status: '订单状态', created_at: '下单时间' },
  products: { id: '商品ID', name: '商品名称', price: '商品单价', category_id: '所属分类', stock: '库存数量' },
  categories: { id: '分类ID', name: '分类名称', parent_id: '上级分类' },
}

/** 同名字段在多张表含义不一致时的兜底叫法 */
const GENERIC_COLUMN_BIZ: Record<string, string> = {
  id: 'ID', created_at: '创建时间', status: '状态', name: '名称',
}

/** 常见枚举值的业务含义 */
const VALUE_BIZ: Record<string, string> = {
  active: '正常（活跃）', inactive: '已停用',
  completed: '已完成', pending: '待处理', cancelled: '已取消', paid: '已支付',
}

const JOIN_TYPE_BIZ: Record<string, string> = {
  INNER: '只保留两边能对应上的记录',
  LEFT: '左边表的记录全部保留，对不上的右边留空',
  RIGHT: '右边表的记录全部保留，对不上的左边留空',
  FULL: '两边记录全部保留，对不上的留空',
  CROSS: '两边记录两两组合',
}

const OP_BIZ: Record<string, string> = { '=': '是', '>': '大于', '<': '小于', '>=': '不低于', '<=': '不超过', '!=': '不是', '<>': '不是' }

const AGG_BIZ: Record<string, string> = { SUM: '总和', AVG: '平均值', MAX: '最大值', MIN: '最小值' }

interface BizCtx {
  /** 表别名 → 表名，如 u → users */
  aliases: Record<string, string>
  /** 本次查询涉及的表 */
  tables: string[]
  /** 结果列别名 → 业务含义，供 ORDER BY revenue 这类引用反查 */
  resultAliases: Record<string, string>
  /** 多表查询时字段说明里标注来源表 */
  showTable: boolean
}

/** 从 SQL 里提取「表别名 → 表名」的对应关系，如 FROM users u */
function extractAliases(sql: string): Record<string, string> {
  const KEYWORDS = new Set(['WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'ON', 'GROUP', 'ORDER', 'LIMIT', 'HAVING', 'SET', 'VALUES'])
  const map: Record<string, string> = {}
  for (const m of sql.matchAll(/(?:FROM|JOIN|INTO|UPDATE)\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?/gi)) {
    const table = m[1].toLowerCase()
    map[table] = table
    const alias = m[2]?.toLowerCase()
    if (alias && !KEYWORDS.has(alias.toUpperCase())) map[alias] = table
  }
  return map
}

/** 把 u.username 这样的字段引用翻译成业务叫法 */
function columnLabel(ref: string, ctx: BizCtx): string {
  const key = ref.trim().toLowerCase()
  if (ctx.resultAliases[key]) return ctx.resultAliases[key]
  const parts = key.split('.')
  const col = parts[parts.length - 1]
  const table = parts.length > 1 ? ctx.aliases[parts[0]] : undefined
  if (table && COLUMN_BIZ[table]?.[col]) return COLUMN_BIZ[table][col]
  if (!table) {
    // 没写表名时，在本次查询涉及的表里找；多张表含义不一致时用兜底叫法
    const labels = new Set<string>()
    for (const t of ctx.tables) if (COLUMN_BIZ[t]?.[col]) labels.add(COLUMN_BIZ[t][col])
    if (labels.size === 1) return [...labels][0]
    if (labels.size > 1) return GENERIC_COLUMN_BIZ[col] || col
    for (const t of Object.keys(COLUMN_BIZ)) {
      if (COLUMN_BIZ[t][col]) return COLUMN_BIZ[t][col]
    }
  }
  return GENERIC_COLUMN_BIZ[col] || col
}

/** 聚合表达式的业务叫法，如 COUNT(o.id) → 订单数量、SUM(o.amount) → 订单金额的总和 */
function aggLabel(fnRaw: string, inner: string, distinct: boolean, ctx: BizCtx): string {
  const fn = fnRaw.toUpperCase()
  if (fn === 'COUNT') {
    let noun = '记录'
    if (inner.trim() !== '*') {
      const t = inner.includes('.') ? ctx.aliases[inner.split('.')[0].toLowerCase()] : undefined
      noun = t && TABLE_BIZ[t] && /(^|\.)id$/i.test(inner.trim()) ? TABLE_BIZ[t].label.replace(/表$/, '') : columnLabel(inner, ctx)
    }
    return `${distinct ? '去重后的' : ''}${noun}数量`
  }
  const target = inner.trim() === '*' ? '记录' : columnLabel(inner, ctx)
  return `${target}的${distinct ? '去重' : ''}${AGG_BIZ[fn] || fn}`
}

/** 把 SELECT 里的一个字段表达式翻译成业务说明 */
function explainField(raw: string, ctx: BizCtx): string {
  let expr = raw.trim()
  let alias: string | undefined
  const asMatch = expr.match(/^([\s\S]+?)\s+AS\s+([a-zA-Z_]\w*)$/i)
  if (asMatch) { expr = asMatch[1].trim(); alias = asMatch[2] }
  const aliasNote = alias ? `（结果里叫「${alias}」）` : ''

  if (expr === '*') return '全部字段'

  const fn = expr.match(/^(COUNT|SUM|AVG|MAX|MIN)\s*\(\s*(DISTINCT\s+)?([\s\S]*?)\s*\)$/i)
  if (fn) return aggLabel(fn[1], fn[3], !!fn[2], ctx) + aliasNote

  const distinct = /^DISTINCT\s+/i.test(expr)
  if (distinct) expr = expr.replace(/^DISTINCT\s+/i, '')

  const notes: string[] = []
  const table = expr.includes('.') ? ctx.aliases[expr.split('.')[0].toLowerCase()] : undefined
  if (ctx.showTable && table && TABLE_BIZ[table]) notes.push(`来自${TABLE_BIZ[table].label}`)
  if (distinct) notes.push('去重')
  if (alias) notes.push(`结果里叫「${alias}」`)
  return columnLabel(expr, ctx) + (notes.length ? `（${notes.join('，')}）` : '')
}

/** 把一条 WHERE / HAVING 条件翻译成大白话 */
function explainCondition(rawCond: string, ctx: BizCtx): string {
  const cond = rawCond.trim().replace(/[;)]+\s*$/, '') // 去掉末尾多余的分号/右括号（子查询场景）
  let m: RegExpMatchArray | null

  // YEAR(col) = 2024 → 创建时间的年份是 2024 年
  if ((m = cond.match(/^YEAR\s*\(\s*([\w.]+)\s*\)\s*=\s*(\d{4})$/i)))
    return `${columnLabel(m[1], ctx)}的年份是 ${m[2]} 年`

  // COUNT(o.id) > 10（HAVING 里的聚合条件）
  if ((m = cond.match(/^(COUNT|SUM|AVG|MAX|MIN)\s*\(\s*(DISTINCT\s+)?([\s\S]*?)\s*\)\s*(>=|<=|!=|<>|=|>|<)\s*(\d+(?:\.\d+)?)$/i)))
    return `${aggLabel(m[1], m[3], !!m[2], ctx)}${OP_BIZ[m[4]]} ${m[5]}`

  // col IN (...) / col IN (子查询)
  if ((m = cond.match(/^([\w.]+)\s+IN\s*\(([\s\S]*)$/i))) {
    const label = columnLabel(m[1], ctx)
    if (/SELECT/i.test(m[2])) return `${label}在子查询筛出的范围内`
    const vals = m[2].replace(/\)\s*$/, '').split(',').map(s => s.trim().replace(/^'(.*)'$/, '$1'))
    return `${label}是 ${vals.map(v => `「${VALUE_BIZ[v] || v}」`).join('、')} 之一`
  }

  // col LIKE '%x%'
  if ((m = cond.match(/^([\w.]+)\s+LIKE\s+'(.*)'$/i))) {
    const label = columnLabel(m[1], ctx)
    const v = m[2]
    if (v.startsWith('%') && v.endsWith('%') && v.length > 1) return `${label}包含「${v.slice(1, -1)}」`
    if (v.startsWith('%')) return `${label}以「${v.slice(1)}」结尾`
    if (v.endsWith('%')) return `${label}以「${v.slice(0, -1)}」开头`
    return `${label}匹配「${v}」`
  }

  // col IS NULL / IS NOT NULL
  if ((m = cond.match(/^([\w.]+)\s+IS\s+(NOT\s+)?NULL$/i)))
    return `${columnLabel(m[1], ctx)}${m[2] ? '有值（不为空）' : '为空（缺失）'}`

  // col op 值 / col op col（两列对应一般是关联条件）
  if ((m = cond.match(/^([\w.]+)\s*(>=|<=|!=|<>|=|>|<)\s*([\s\S]+)$/))) {
    const label = columnLabel(m[1], ctx)
    const op = OP_BIZ[m[2]]
    const rawVal = m[3].trim()
    const strMatch = rawVal.match(/^'(.*)'$/)
    if (strMatch) {
      const v = strMatch[1]
      if (/^\d{4}-\d{2}-\d{2}/.test(v)) {
        const DATE_OP: Record<string, string> = { '=': '是', '>': '晚于', '<': '早于', '>=': '不早于', '<=': '不晚于', '!=': '不是', '<>': '不是' }
        return `${label}${DATE_OP[m[2]]} ${v}`
      }
      return `${label}${op}「${VALUE_BIZ[v] || v}」`
    }
    if (/^\d+(\.\d+)?$/.test(rawVal)) return `${label}${op} ${rawVal}`
    if (/^[a-zA-Z_]\w*(\.[a-zA-Z_]\w*)?$/.test(rawVal))
      return `${label}与${columnLabel(rawVal, ctx)}一一对应`
    return `${label}${op} ${rawVal}`
  }

  return `原始条件：${cond}`
}

/** 把一条 JOIN 翻译成业务说明 */
function explainJoin(j: { type: string; table: string; condition: string }, ctx: BizCtx): string {
  const t = j.table.toLowerCase()
  const label = TABLE_BIZ[t]?.label || t
  const cond = explainCondition(j.condition, ctx)
  const typeText = JOIN_TYPE_BIZ[j.type.toUpperCase()] || ''
  return `关联「${label}」：${cond}${typeText ? `；${typeText}` : ''}`
}

/** 把 ORDER BY 的一项翻译成业务说明 */
function explainOrderBy(raw: string, ctx: BizCtx): string {
  const m = raw.trim().match(/^([\s\S]+?)(?:\s+(ASC|DESC))?$/i)
  const label = columnLabel(m?.[1] || raw, ctx)
  const desc = (m?.[2] || 'ASC').toUpperCase() === 'DESC'
  const isTime = /时间|日期/.test(label)
  const dir = desc ? (isTime ? '最新的在前' : '从大到小') : (isTime ? '最早的在前' : '从小到大')
  return `按${label}排序（${dir}）`
}

/** 一句话总结整条查询 */
function buildSummary(parsed: ParsedQuery, view: Omit<BizView, 'summary'>): string {
  const tableNames = view.tables.map(t => `「${t.label}」`).join('、')
  if (parsed.type !== 'SELECT') return `这是一条 ${parsed.type} 操作，涉及${tableNames}。`
  const names = view.fields.map(f => f.text.replace(/（.*?）/g, ''))
  const parts = [`从${tableNames}里`, `查出 ${names.slice(0, 4).join('、')}${names.length > 4 ? ' 等' : ''}`]
  if (view.filters.length) parts.push(`只看符合 ${view.filters.length} 个条件的记录`)
  if (parsed.groupBy.length) parts.push('并按组汇总')
  if (parsed.limit) parts.push(`最多取 ${parsed.limit} 条`)
  return parts.join('，') + '。'
}

/** 根据解析结果生成业务视角解读 */
export function buildBizView(parsed: ParsedQuery, sql: string): BizView {
  const ctx: BizCtx = {
    aliases: extractAliases(sql),
    tables: parsed.tables,
    resultAliases: {},
    showTable: parsed.tables.length > 1,
  }
  // 先翻译字段，并记录结果列别名的含义（供 ORDER BY revenue 这类引用反查）
  const fields = parsed.columns.map(raw => {
    const text = explainField(raw, ctx)
    const asMatch = raw.match(/\s+AS\s+([a-zA-Z_]\w*)$/i)
    if (asMatch) ctx.resultAliases[asMatch[1].toLowerCase()] = text.replace(/（.*?）/g, '')
    return { raw, text }
  })

  const tables = parsed.tables.map(t => ({
    name: t,
    label: TABLE_BIZ[t]?.label || t,
    desc: TABLE_BIZ[t]?.desc || '（暂无业务说明）',
    rowCount: SCHEMA.find(s => s.name === t)?.rowCount,
  }))

  const filters = parsed.whereConditions.map(raw => ({ raw: raw.replace(/\s+/g, ' ').replace(/\s*[;)]+\s*$/, ''), text: explainCondition(raw, ctx) }))
  const joins = parsed.joins.map(j => ({ raw: `${j.type} JOIN ${j.table} ON ${j.condition}`, text: explainJoin(j, ctx) }))

  const extras: string[] = []
  if (parsed.groupBy.length) extras.push(`按 ${parsed.groupBy.map(g => columnLabel(g, ctx)).join('、')} 分组统计`)
  const having = sql.match(/HAVING\s+([\s\S]*?)(?:\s+ORDER|\s+LIMIT|$)/i)
  if (having) extras.push(`分组后再筛选：${explainCondition(having[1], ctx)}`)
  if (parsed.orderBy.length) extras.push(...parsed.orderBy.map(o => explainOrderBy(o, ctx)))
  if (/\bDISTINCT\b/i.test(sql)) extras.push('结果会去掉重复行')
  if (parsed.limit) extras.push(`最多返回 ${parsed.limit} 条记录`)

  const view: BizView = { summary: '', tables, fields, filters, joins, extras }
  view.summary = buildSummary(parsed, view)
  return view
}

export const SQL_TEMPLATES = [
  { name: '基础查询', sql: `SELECT id, username, email
FROM users
WHERE status = 'active'
LIMIT 100;` },
  { name: '多表JOIN', sql: `SELECT u.username, o.id AS order_id, p.name AS product, o.amount
FROM users u
INNER JOIN orders o ON u.id = o.user_id
INNER JOIN products p ON o.product_id = p.id
WHERE o.status = 'completed'
ORDER BY o.created_at DESC
LIMIT 50;` },
  { name: '聚合分析', sql: `SELECT c.name AS category, COUNT(o.id) AS order_count, SUM(o.amount) AS revenue, AVG(o.amount) AS avg_amount
FROM categories c
LEFT JOIN products p ON c.id = p.category_id
LEFT JOIN orders o ON p.id = o.product_id
GROUP BY c.id, c.name
HAVING COUNT(o.id) > 10
ORDER BY revenue DESC;` },
  { name: '子查询', sql: `SELECT username, email
FROM users
WHERE id IN (
  SELECT DISTINCT user_id
  FROM orders
  WHERE amount > 1000
  AND created_at >= '2024-01-01'
)
ORDER BY username;` },
  { name: '全表扫描', sql: `SELECT *
FROM orders
WHERE YEAR(created_at) = 2024;` },
]

export const SCHEMA_TABLES = SCHEMA

export const useSQLStore = defineStore('sql', () => {
  const sql = ref(SQL_TEMPLATES[0].sql)
  const parsed = ref<ParsedQuery | null>(null)
  const plan = ref<QueryPlan | null>(null)
  const activeSchema = ref<SQLTable | null>(null)

  function analyze() {
    parsed.value = parseSQL(sql.value)
    plan.value = buildPlan(parsed.value)
  }

  const complexityLabel = computed(() => {
    const c = parsed.value?.complexity || 0
    if (c <= 2) return { label: '简单', color: 'text-green-400' }
    if (c <= 5) return { label: '中等', color: 'text-yellow-400' }
    if (c <= 8) return { label: '复杂', color: 'text-orange-400' }
    return { label: '非常复杂', color: 'text-red-400' }
  })

  const businessView = computed(() => parsed.value ? buildBizView(parsed.value, sql.value) : null)

  return { sql, parsed, plan, activeSchema, complexityLabel, businessView, analyze }
})
