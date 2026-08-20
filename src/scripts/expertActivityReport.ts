/**
 * Админский отчёт активности экспертов по разметке (caveat_reviews).
 *
 * Идентификация эксперта - reviewer_token (анонимный uuid из localStorage устройства).
 * Прямой связки токен -> имя в схеме нет. Единственный источник контакта - council_interest.telegram,
 * который эксперт мог оставить добровольно на странице /council (не все это делают).
 * Поэтому по каждому эксперту показываем telegram, если он есть, иначе только токен и его историю голосов.
 *
 * Слои по caveat_id:
 *   < 1000   - основной слой оговорок (caveats/caveats_filtered.json)
 *   >= 1000  - карточки совета (council/council_cards.json), включая вторую пачку 1009-1017
 *
 * Запуск (только консоль + запись ops/expert-activity-YYYY-MM-DD.md, страницы не трогает):
 *   railway run npx tsx src/scripts/expertActivityReport.ts
 * либо вручную:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npx tsx src/scripts/expertActivityReport.ts
 */
import * as fs from "fs";
import * as path from "path";

interface Review {
  caveat_id: number;
  verdict: "confirm" | "reject" | "depends" | "not_encountered";
  comment: string | null;
  reviewer_token: string;
  reviewer_profile: string | null;
  reviewer_practice: "criminal" | "civil" | "both" | null;
  created_at: string;
}

interface CouncilInterest {
  id: number;
  reviewer_token: string;
  telegram: string | null;
  reviewed_count: number;
  created_at: string;
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error("Задайте SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY в окружении.");
  process.exit(1);
}

const COUNCIL_ID_THRESHOLD = 1000;
const SECOND_BATCH_IDS = Array.from({ length: 9 }, (_, i) => 1009 + i); // 1009..1017
const ACTIVE_DAYS = 7;
const COOLED_DAYS = 14;
const CONTACT_SUFFIX = "-contact";
const DAY_MS = 24 * 60 * 60 * 1000;

async function fetchAll(): Promise<Review[]> {
  const rows: Review[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/caveat_reviews?select=caveat_id,verdict,comment,reviewer_token,reviewer_profile,reviewer_practice,created_at&order=created_at.asc&offset=${offset}&limit=${pageSize}`,
      {
        headers: {
          apikey: SERVICE_ROLE_KEY!,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        },
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const page = (await res.json()) as Review[];
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

async function fetchCouncil(): Promise<CouncilInterest[]> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/council_interest?select=id,reviewer_token,telegram,reviewed_count,created_at&order=created_at.asc`,
    {
      headers: {
        apikey: SERVICE_ROLE_KEY!,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      },
    },
  );
  if (!res.ok) {
    console.error(`council_interest недоступна: HTTP ${res.status}`);
    return [];
  }
  return (await res.json()) as CouncilInterest[];
}

// Тот же приём склейки, что и в caveatReport.ts: страница шлёт токен+"-contact" второй строкой.
function telegramByBaseToken(council: CouncilInterest[]): Map<string, string> {
  const byBase = new Map<string, CouncilInterest[]>();
  for (const ci of council) {
    const base = ci.reviewer_token.endsWith(CONTACT_SUFFIX)
      ? ci.reviewer_token.slice(0, -CONTACT_SUFFIX.length)
      : ci.reviewer_token;
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(ci);
  }
  const out = new Map<string, string>();
  for (const [base, rows] of byBase) {
    const withContact = rows.filter((r) => r.telegram);
    if (withContact.length) out.set(base, withContact[withContact.length - 1].telegram!);
  }
  return out;
}

interface ExpertStats {
  token: string;
  label: string;
  profile: string | null;
  total: number;
  councilVotes: number;
  mainVotes: number;
  comments: number;
  firstAt: string;
  lastAt: string;
  daysSinceLast: number;
  secondBatchDone: number;
}

function fmtDate(iso: string): string {
  return iso.substring(0, 10);
}

async function main(): Promise<void> {
  const reviews = await fetchAll();
  const council = await fetchCouncil();
  const telegramMap = telegramByBaseToken(council);

  const byToken = new Map<string, Review[]>();
  for (const r of reviews) {
    if (!byToken.has(r.reviewer_token)) byToken.set(r.reviewer_token, []);
    byToken.get(r.reviewer_token)!.push(r);
  }

  const now = Date.now();
  const experts: ExpertStats[] = [];
  for (const [token, votes] of byToken) {
    const sorted = [...votes].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const firstAt = sorted[0].created_at;
    const lastAt = sorted[sorted.length - 1].created_at;
    const daysSinceLast = Math.floor((now - new Date(lastAt).getTime()) / DAY_MS);
    const councilVotes = votes.filter((v) => v.caveat_id >= COUNCIL_ID_THRESHOLD).length;
    const mainVotes = votes.length - councilVotes;
    const comments = votes.filter((v) => v.comment).length;
    const secondBatchDone = new Set(
      votes.filter((v) => SECOND_BATCH_IDS.includes(v.caveat_id)).map((v) => v.caveat_id),
    ).size;
    const profile = votes.find((v) => v.reviewer_profile)?.reviewer_profile ?? null;
    const telegram = telegramMap.get(token);
    const label = telegram ?? `${token.substring(0, 8)}...`;
    experts.push({
      token, label, profile, total: votes.length, councilVotes, mainVotes,
      comments, firstAt, lastAt, daysSinceLast, secondBatchDone,
    });
  }
  experts.sort((a, b) => b.total - a.total);

  console.log(`Экспертов с голосами: ${experts.length}; голосов всего: ${reviews.length}\n`);

  console.log("=== ЛИДЕРБОРД ПО ЭКСПЕРТАМ ===");
  console.log(
    "эксперт".padEnd(20) + "всего".padStart(7) + "совет".padStart(7) + "основной".padStart(10) +
      "коммент".padStart(9) + "  первый".padEnd(13) + "последний".padEnd(13) + "дней назад".padStart(11) +
      "  batch2",
  );
  for (const e of experts) {
    console.log(
      e.label.padEnd(20).substring(0, 20) + String(e.total).padStart(7) + String(e.councilVotes).padStart(7) +
        String(e.mainVotes).padStart(10) + String(e.comments).padStart(9) + "  " + fmtDate(e.firstAt).padEnd(11) +
        fmtDate(e.lastAt).padEnd(13) + String(e.daysSinceLast).padStart(11) + `  ${e.secondBatchDone}/9`,
    );
  }

  console.log("\n=== ВТОРАЯ ПАЧКА (1009-1017), отклик по дням ===");
  const batch2Votes = reviews.filter((r) => SECOND_BATCH_IDS.includes(r.caveat_id));
  const byDay = new Map<string, { votes: number; voters: Set<string> }>();
  for (const v of batch2Votes) {
    const day = fmtDate(v.created_at);
    if (!byDay.has(day)) byDay.set(day, { votes: 0, voters: new Set() });
    const d = byDay.get(day)!;
    d.votes += 1;
    d.voters.add(v.reviewer_token);
  }
  const days = [...byDay.keys()].sort();
  if (days.length) {
    for (const day of days) {
      const d = byDay.get(day)!;
      console.log(`${day}: голосов ${d.votes}, экспертов ${d.voters.size}`);
    }
  } else {
    console.log("голосов по второй пачке пока нет");
  }
  const expertsWithBatch2 = experts.filter((e) => e.secondBatchDone > 0).sort((a, b) => b.secondBatchDone - a.secondBatchDone);
  console.log(`\nПрогресс по эксперту (${expertsWithBatch2.length} начали):`);
  for (const e of expertsWithBatch2) {
    console.log(`  ${e.label}: ${e.secondBatchDone}/9`);
  }

  const active = experts.filter((e) => e.daysSinceLast <= ACTIVE_DAYS);
  const cooled = experts.filter((e) => e.daysSinceLast >= COOLED_DAYS);
  const notStartedBatch2 = experts.filter((e) => e.secondBatchDone === 0);

  console.log("\n=== СВОДКА ===");
  console.log(`Активны за последние ${ACTIVE_DAYS} дней: ${active.length}`);
  for (const e of active) console.log(`  ${e.label} (последний голос ${fmtDate(e.lastAt)})`);
  console.log(`Остыли (молчат ${COOLED_DAYS}+ дней): ${cooled.length}`);
  for (const e of cooled) console.log(`  ${e.label} (последний голос ${fmtDate(e.lastAt)}, ${e.daysSinceLast} дн. назад)`);
  console.log(`Не начинали вторую пачку: ${notStartedBatch2.length}`);
  for (const e of notStartedBatch2) console.log(`  ${e.label}`);

  // --- markdown ---
  const today = new Date().toISOString().substring(0, 10);
  const opsDir = path.join(__dirname, "..", "..", "ops");
  fs.mkdirSync(opsDir, { recursive: true });
  const outPath = path.join(opsDir, `expert-activity-${today}.md`);

  const lines: string[] = [];
  lines.push(`# Активность экспертов разметки - ${today}`);
  lines.push("");
  lines.push(`Экспертов с голосами: ${experts.length}; голосов всего: ${reviews.length}.`);
  lines.push("");
  lines.push("## Лидерборд");
  lines.push("");
  lines.push("| эксперт | всего | совет | основной | коммент. | первый | последний | дней назад | batch2 |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const e of experts) {
    lines.push(
      `| ${e.label} | ${e.total} | ${e.councilVotes} | ${e.mainVotes} | ${e.comments} | ${fmtDate(e.firstAt)} | ${fmtDate(e.lastAt)} | ${e.daysSinceLast} | ${e.secondBatchDone}/9 |`,
    );
  }
  lines.push("");
  lines.push("## Вторая пачка (1009-1017): отклик по дням");
  lines.push("");
  if (days.length) {
    lines.push("| день | голосов | экспертов |");
    lines.push("|---|---|---|");
    for (const day of days) {
      const d = byDay.get(day)!;
      lines.push(`| ${day} | ${d.votes} | ${d.voters.size} |`);
    }
  } else {
    lines.push("Голосов по второй пачке пока нет.");
  }
  lines.push("");
  lines.push(`## Вторая пачка: прогресс по эксперту (${expertsWithBatch2.length} начали)`);
  lines.push("");
  lines.push("| эксперт | размечено |");
  lines.push("|---|---|");
  for (const e of expertsWithBatch2) lines.push(`| ${e.label} | ${e.secondBatchDone}/9 |`);
  lines.push("");
  lines.push("## Сводка");
  lines.push("");
  lines.push(`Активны за последние ${ACTIVE_DAYS} дней: ${active.length}`);
  for (const e of active) lines.push(`- ${e.label} (последний голос ${fmtDate(e.lastAt)})`);
  lines.push("");
  lines.push(`Остыли (молчат ${COOLED_DAYS}+ дней): ${cooled.length}`);
  for (const e of cooled) lines.push(`- ${e.label} (последний голос ${fmtDate(e.lastAt)}, ${e.daysSinceLast} дн. назад)`);
  lines.push("");
  lines.push(`Не начинали вторую пачку: ${notStartedBatch2.length}`);
  for (const e of notStartedBatch2) lines.push(`- ${e.label}`);
  lines.push("");

  fs.writeFileSync(outPath, lines.join("\n"), "utf-8");
  console.log(`\nОтчёт записан: ${outPath}`);
}

main().catch((e) => {
  console.error("fatal:", e);
  process.exit(1);
});
