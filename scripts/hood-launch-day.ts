// ─────────────────────────────────────────────────────────────────────────────
// HOOD LAUNCH DAY — the one-command orchestrator. Runs every step of the $LOOP
// launch on Pons in order, with per-step logs, and RESUMES where it left off
// (state file) so a failure at step 5 never re-launches the token at step 2.
//
//   1. PREFLIGHT   balances, Pons open, live fee, socials configured
//   2. LAUNCH      cast send from the founder's `treasury` keystore account
//                  (interactive password prompt — the key never touches this
//                  process). --tx <hash> skips this if already launched.
//   3. VERIFY      token + pool re-derived from the chain (never trusted)
//   3b. AUTONOMY   setFeeRedirect → agent wallet, so it can collect its own fees
//   4. SITE        project_chains(loop,hood) row + NEXT_PUBLIC_HOOD_LOOP_MINT + deploy
//   5. PAUSE       founder does the REAL test swap on the page (Enter to go on)
//   6. X THREAD    image + quote-tweet + replies; tweet 1 URL captured
//   7. TELEGRAM    channel announce INCLUDING the tweet URL (founder pins)
//   8. DISCORD     #announcements INCLUDING the tweet URL
//
// All CONTENT (launch params, thread, announce templates) comes from a private
// config outside the repo — no marketing copy is committed here (founder rule).
//
//   set -a; source .env.local; set +a
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/hood-launch-day.ts \
//     ~/Desktop/dev/loop-private-notes/hood-launch-day.config.json [--tx 0x…]
//
//   --dry-run  répète tout le preflight (Pons ouvert, fee live, feeWallet,
//              keystore == trésor, solde, thread, réseaux) puis s'arrête AVANT
//              de signer quoi que ce soit. À lancer d'abord, toujours.
// ─────────────────────────────────────────────────────────────────────────────
import fs from "fs";
import path from "path";
import readline from "readline";
import { spawnSync } from "child_process";
import { createClient } from "@supabase/supabase-js";
import {
  encodeLaunchToken,
  launchValueWei,
  PONS_FACTORY,
  PONS_LOCKER,
  type PonsTokenParams,
} from "../lib/chains/pons";
import { readLaunchFeeWei, readLaunchEnabled, verifyPonsLaunchTx } from "../lib/chains/pons-launch";
import { readFeeRecipient } from "../lib/chains/pons-fees";
import { sendTweet, uploadTweetMedia, isXConfigured } from "../lib/x-send";
import { sendTelegramMessage, isTelegramConfigured } from "../lib/telegram-send";
import { isDiscordBotConfigured, findChannelId, postToChannel } from "../lib/discord-bot";

interface Config {
  /**
   * Pons launch params. `feeWallet` is REQUIRED here, not optional as in
   * PonsTokenParams: leaving it out makes Pons fall back to msg.sender, so the
   * destination of every future trading fee would depend on which wallet
   * happened to sign. Decision A: it is the creator/treasury wallet.
   */
  token: PonsTokenParams & { feeWallet: string };
  devBuyEth: number;
  salt: string;
  /** cast keystore account name holding the treasury key. */
  castAccount: string;
  /** Provisioned Hood agent EVM wallet (Privy), written into project_chains. */
  agentWallet?: string | null;
  treasury: string;
  /** Thread spec (same format as scripts/post-thread.ts). */
  threadSpecPath: string;
  /** Announce templates — {tweetUrl} {token} placeholders. */
  telegramHtml: string;
  discordText: string;
}
interface ThreadEntry { text: string; imagePath?: string; quoteTweetId?: string }
interface State {
  txHash?: string;
  token?: string;
  pool?: string;
  /** setFeeRedirect(token, agent) landed — the step that makes Hood autonomous. */
  redirectDone?: boolean;
  siteDone?: boolean;
  /** Tweet ids posted so far, in order — so a mid-thread failure resumes from
   *  the next tweet instead of re-posting the ones already public. */
  threadPostedIds?: string[];
  tweetUrl?: string;
  telegramDone?: boolean;
  discordDone?: boolean;
}

const RPC = process.env.HOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const configPath = process.argv[2];
const txFlag = (() => { const i = process.argv.indexOf("--tx"); return i > 0 ? process.argv[i + 1] : undefined; })();
/** Rehearsal: run every preflight check, then stop before spending anything. */
const dryRun = process.argv.includes("--dry-run");
// Steps done BY HAND — so a resume finishes the launch instead of re-posting
// what is already public. Earned the hard way on 2026-07-24: the script died at
// the deploy step, the founder posted X + Telegram manually, and a naive resume
// would have double-posted both to announce the same launch twice.
const tweetUrlFlag = (() => { const i = process.argv.indexOf("--tweet-url"); return i > 0 ? process.argv[i + 1] : undefined; })();
const doneFlag = (() => {
  const i = process.argv.indexOf("--done");
  return new Set((i > 0 ? process.argv[i + 1] ?? "" : "").split(",").map((s) => s.trim()).filter(Boolean));
})();

const step = (n: number | string, label: string) => console.log(`\n━━━ ${n}. ${label} ━━━`);
const ok = (m: string) => console.log(`  ✅ ${m}`);
const info = (m: string) => console.log(`  · ${m}`);
const warn = (m: string) => console.log(`  ⚠️  ${m}`);
const die: (m: string) => never = (m) => { console.error(`  ❌ ${m}`); process.exit(1); };

/** Did the deploy actually land? Ask production for this mint's Hood market —
 *  the CLI's exit code has lied before (deployed fine, then exited non-zero),
 *  and what we care about is whether the page serves real data. Best-effort:
 *  never throws, so a network blip can't take the launch down. */
async function siteServesHoodMint(mint: string, tries = 6): Promise<boolean> {
  const base = (process.env.NEXT_PUBLIC_SITE_URL || "https://looplabs.fun").replace(/\/$/, "");
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${base}/api/hood-market?mint=${encodeURIComponent(mint)}&p=loop&tf=1H`);
      const j = (await r.json()) as { stats?: { priceUsd?: number } | null };
      if (r.ok && j?.stats?.priceUsd) return true;
    } catch {
      /* keep waiting — the deploy may still be propagating */
    }
    await new Promise((s) => setTimeout(s, 20_000));
  }
  return false;
}

async function rpcCall(method: string, params: unknown[]): Promise<string> {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return ((await r.json()) as { result?: string }).result ?? "0x0";
}

function pause(msg: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(`\n⏸  ${msg}\n   [Entrée pour continuer] `, () => { rl.close(); res(); }));
}

(async () => {
  if (!configPath || configPath.startsWith("--")) {
    die(
      "usage: hood-launch-day.ts <config.json> [--tx 0x…] [--dry-run]\n" +
      "              [--tweet-url https://x.com/…] [--done site,x,telegram,discord]\n" +
      "     --done marque les étapes déjà faites À LA MAIN (jamais re-postées).\n" +
      "     ex. reprendre après un crash, X+TG postés à la main, il ne reste que Discord :\n" +
      "       hood-launch-day.ts cfg.json --tweet-url https://x.com/… --done site,x,telegram"
    );
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8")) as Config;
  const statePath = path.join(path.dirname(configPath), "hood-launch-day-state.json");
  const state: State = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  if (txFlag) state.txHash = txFlag;
  // Seed steps already completed by hand before touching anything public.
  if (tweetUrlFlag) { state.tweetUrl = tweetUrlFlag; save(); }
  for (const [flag, mark] of [
    ["site", () => { state.siteDone = true; }],
    ["x", () => { if (!state.tweetUrl) die("--done x exige --tweet-url (les templates TG/Discord citent le tweet)."); }],
    ["telegram", () => { state.telegramDone = true; }],
    ["discord", () => { state.discordDone = true; }],
  ] as const) {
    if (doneFlag.has(flag)) { mark(); save(); info(`étape « ${flag} » marquée faite à la main — on ne la re-poste pas`); }
  }

  // ── 1. PREFLIGHT ────────────────────────────────────────────────────────
  step(1, "PREFLIGHT");
  const enabled = await readLaunchEnabled();
  if (enabled !== true) die(`Pons launchEnabled = ${enabled} — lancements fermés.`);
  ok("Pons: lancements ouverts");
  const feeWei = await readLaunchFeeWei();
  if (feeWei == null) die("impossible de lire launchFee()");
  if (!/^0x[0-9a-fA-F]{40}$/.test(cfg.token.feeWallet || "")) {
    die("config.token.feeWallet manquant/invalide — c'est lui qui reçoit le dev-buy ET toutes les fees futures. STOP.");
  }
  const devBuyWei = BigInt(Math.round(cfg.devBuyEth * 1e18));
  const valueWei = launchValueWei(feeWei, devBuyWei);
  ok(`launchFee live: ${Number(feeWei) / 1e18} ETH · dev-buy: ${cfg.devBuyEth} ETH · value totale: ${Number(valueWei) / 1e18} ETH`);
  info(`X: ${isXConfigured() ? "✓" : "✗ NON CONFIGURÉ"} · Telegram: ${isTelegramConfigured() ? "✓" : "✗"} · Discord bot: ${isDiscordBotConfigured() ? "✓" : "✗"}`);
  if (!isXConfigured() || !isTelegramConfigured() || !isDiscordBotConfigured()) die("configure les réseaux avant le jour J.");
  const thread = JSON.parse(fs.readFileSync(cfg.threadSpecPath, "utf8")) as ThreadEntry[];
  if (!thread.length) die("thread vide");
  for (const [i, e] of thread.map((e, i) => [i, e] as const)) {
    if (e.text.length > 280) die(`tweet ${i + 1}: ${e.text.length} chars (> 280)`);
    // X shadow-suppresses tweets carrying more than one cashtag — the same
    // guard scripts/post-thread.ts flags. Catch it before the launch, not after.
    const cashtags = (e.text.match(/\$[A-Za-z]+/g) ?? []).length;
    if (cashtags > 1) die(`tweet ${i + 1}: ${cashtags} cashtags (X n'en tolère qu'1 — risque de suppression)`);
    if (e.imagePath && !fs.existsSync(e.imagePath)) die(`tweet ${i + 1}: image introuvable ${e.imagePath}`);
  }
  ok(`thread: ${thread.length} tweets valides`);
  if (!state.txHash) {
    // The keystore account is what SIGNS and PAYS. Confirm it actually holds the
    // treasury key BEFORE spending: otherwise the balance check below passes on
    // cfg.treasury while cast draws the dev-buy from whatever wallet the keystore
    // really contains. `cast wallet address` prompts for the password (which the
    // send needs anyway); the key itself never leaves the keystore.
    const addrRes = spawnSync("cast", ["wallet", "address", "--account", cfg.castAccount],
      { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" });
    const signer = (addrRes.stdout ?? "").trim().toLowerCase();
    if (addrRes.status !== 0 || !/^0x[0-9a-f]{40}$/.test(signer)) {
      die(`keystore "${cfg.castAccount}" illisible (mauvais mot de passe ou compte absent). Importe la clé du trésor: cast wallet import ${cfg.castAccount} --interactive`);
    }
    if (signer !== cfg.treasury.toLowerCase()) {
      die(`le keystore "${cfg.castAccount}" signe depuis ${signer}, PAS le trésor ${cfg.treasury} — il paierait le dev-buy depuis le mauvais wallet. Ré-importe la bonne clé.`);
    }
    // Same wallet must be the feeWallet too (Decision A: treasury == creator ==
    // feeWallet), or the config disagrees with itself.
    if (signer !== cfg.token.feeWallet.toLowerCase()) {
      die(`trésor ${cfg.treasury} ≠ feeWallet ${cfg.token.feeWallet} dans la config — ils doivent être identiques (treasury == feeWallet).`);
    }
    ok(`keystore "${cfg.castAccount}" = trésor ${cfg.treasury} ✓`);
    const bal = BigInt(await rpcCall("eth_getBalance", [cfg.treasury, "latest"]));
    const gasMargin = BigInt(Math.round(0.001 * 1e18));
    if (bal < valueWei + gasMargin) {
      die(`trésor ${cfg.treasury}: ${Number(bal) / 1e18} ETH — il faut ≥ ${Number(valueWei + gasMargin) / 1e18} (value + ~0.001 gas)`);
    }
    ok(`trésor financé: ${Number(bal) / 1e18} ETH`);
  } else info("launch déjà fait (--tx/state) — solde non vérifié");

  // Rehearsal stop. Everything above is read-only, so --dry-run proves the whole
  // configuration — Pons open, live fee, feeWallet, keystore == treasury,
  // balance, thread, socials — without signing or spending. Without it the only
  // way to find a bad config was to run the real, irreversible launch.
  if (dryRun) {
    console.log(`\n✅ DRY-RUN OK — tout est prêt, rien n'a été dépensé.
  token     ${cfg.token.name} (${cfg.token.symbol})
  feeWallet ${cfg.token.feeWallet}  ← reçoit le dev-buy ET toutes les fees futures
  value     ${Number(valueWei) / 1e18} ETH (fee ${Number(feeWei) / 1e18} + dev-buy ${cfg.devBuyEth})
  thread    ${thread.length} tweets
  Relance SANS --dry-run pour lancer pour de vrai.\n`);
    process.exit(0);
  }

  // ── 2. LAUNCH ───────────────────────────────────────────────────────────
  step(2, "LAUNCH sur Pons");
  if (state.txHash) { info(`déjà lancé: ${state.txHash}`); }
  else {
    const data = encodeLaunchToken(cfg.token, { salt: cfg.salt });
    info(`cast send depuis le compte "${cfg.castAccount}" — tape ton mot de passe keystore ci-dessous`);
    const r = spawnSync(
      "cast",
      ["send", PONS_FACTORY, data, "--value", valueWei.toString(), "--account", cfg.castAccount, "--rpc-url", RPC, "--json"],
      { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" }
    );
    const out = r.stdout ?? "";
    const m = out.match(/"transactionHash"\s*:\s*"(0x[0-9a-fA-F]{64})"/) ?? out.match(/(0x[0-9a-fA-F]{64})/);
    if (r.status !== 0 || !m) die(`cast send a échoué (exit ${r.status}).\n${out.slice(-400)}`);
    state.txHash = m[1]; save();
    ok(`tx envoyée: ${state.txHash}`);
  }

  // ── 3. VERIFY ───────────────────────────────────────────────────────────
  step(3, "VÉRIFICATION on-chain");
  if (!state.token) {
    const v = await verifyPonsLaunchTx(state.txHash!);
    if (!v) die("vérification échouée — tx introuvable/revert/pas vers la factory Pons.");
    // What actually decides where the dev buy and every future trading fee go is
    // the launch's feeWallet — NOT who signed. Checking the deployer conflated
    // the two roles and would have passed a launch whose fees were redirected
    // somewhere else entirely. Compare the thing that is irreversible.
    const fw = cfg.token.feeWallet.toLowerCase();
    // feeWallet is the one irreversible parameter — fail CLOSED. A null here
    // means we couldn't re-derive it from the mined tx (a transient
    // getTransactionByHash miss), so we must NOT proceed as if it matched.
    if (!v.feeWallet) {
      die("feeWallet on-chain illisible — impossible de confirmer où vont les fees. Relance (la tx est déjà minée, la vérif reprendra).");
    }
    if (v.feeWallet.toLowerCase() !== fw) {
      die(`feeWallet on-chain ${v.feeWallet} ≠ ${cfg.token.feeWallet} — les fees N'IRAIENT PAS au trésor. STOP.`);
    }
    if (v.from !== fw) {
      warn(`déployeur ${v.from} ≠ feeWallet ${cfg.token.feeWallet} — normal si tu as signé depuis un autre wallet; le dev-buy et les fees vont au feeWallet.`);
    }
    state.token = v.token; state.pool = v.pool ?? undefined; save();
  }
  ok(`token $LOOP (Hood): ${state.token}`);
  ok(`pool: ${state.pool ?? "(à retrouver plus tard)"} · feeWallet = ${cfg.token.feeWallet} ✓`);

  // ── 3b. AUTONOMY ────────────────────────────────────────────────────────
  // Point the locker's fee recipient at the AGENT wallet. This is the single
  // step that makes the Hood side self-funding: `collectFees` only authorises
  // owner | deployer | recipient | feeCollectors, and setFeeCollector is
  // onlyOwner (Pons) — so the agent can collect its own fees ONLY by being the
  // recipient. Without this the cron's fee cycle stands down forever with
  // "not-recipient". Callable by the deployer, which is the keystore we just
  // signed the launch with. Reversible: the deployer can re-point it any time.
  step("3b", "AUTONOMIE (setFeeRedirect → agent)");
  if (!cfg.agentWallet) {
    warn("config.agentWallet absent — les fees resteront collectables par le trésor UNIQUEMENT (pas d'agent autonome sur Hood).");
  } else if (state.redirectDone) {
    info("déjà fait");
  } else {
    const rdata =
      "0x4d133a6d" +
      state.token!.replace(/^0x/, "").toLowerCase().padStart(64, "0") +
      cfg.agentWallet.replace(/^0x/, "").toLowerCase().padStart(64, "0");
    const rr = spawnSync(
      "cast",
      ["send", PONS_LOCKER, rdata, "--account", cfg.castAccount, "--rpc-url", RPC, "--json"],
      { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" }
    );
    if (rr.status !== 0) {
      warn(`setFeeRedirect a échoué — l'agent ne pourra pas collecter seul. Relance ce script pour réessayer.\n${(rr.stdout ?? "").slice(-300)}`);
    } else {
      // Read it back: a silent no-op here would leave the agent unable to
      // collect while everything else looks fine.
      const onchain = (await readFeeRecipient(state.token!)) ?? "";
      if (onchain.toLowerCase() !== cfg.agentWallet.toLowerCase()) {
        warn(`recipient on-chain = ${onchain} ≠ agent ${cfg.agentWallet} — vérifie à la main.`);
      } else {
        state.redirectDone = true; save();
        ok(`fees redirigées vers l'agent ${cfg.agentWallet} — la boucle Hood est autonome (arme HOOD_FEE_CYCLE=1)`);
      }
    }
  }

  // ── 4. SITE ─────────────────────────────────────────────────────────────
  step(4, "SITE (DB + env + deploy)");
  if (state.siteDone) info("déjà fait");
  else {
    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
    // ONE project, N chains: the Hood launch is a DEPLOYMENT of `loop`, recorded
    // in project_chains — never a second `loop-hood` project row. That older
    // shape meant two agents ticking on the same repo and duplicated Claude
    // spend, which is exactly what the multichain refactor removed.
    const { data: existing } = await sb
      .from("project_chains").select("mint")
      .eq("project_key", "loop").eq("chain", "hood").maybeSingle();
    const prevMint = (existing as { mint?: string } | null)?.mint;
    if (prevMint && prevMint.toLowerCase() !== state.token!.toLowerCase()) {
      die(`le déploiement hood de loop existe avec un AUTRE mint (${prevMint}) — résous à la main.`);
    }
    if (!prevMint) {
      const { error: e2 } = await sb.from("project_chains").upsert(
        {
          project_key: "loop",
          chain: "hood",
          mint: state.token,
          // Decision A: the Hood treasury IS the creator wallet, mirroring
          // Solana where treasury == creator. It is also the launch feeWallet,
          // so trading fees land where the agent's runway is counted.
          treasury_wallet: cfg.token.feeWallet,
          agent_wallet: cfg.agentWallet ?? null,
          launchpad: "Pons",
          network: "mainnet",
          launched_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "project_key,chain" }
      );
      if (e2) die(`upsert project_chains(loop,hood): ${e2.message}`);
      ok("déploiement hood enregistré dans project_chains (Pons) — /token?p=loop&chain=hood");
    } else info("déploiement hood déjà enregistré avec ce mint");
    // NOTHING BELOW MAY ABORT THE LAUNCH.
    //
    // The token is already live on-chain and project_chains is written — the
    // site reads the Hood mint from the DB, so the deploy is a nice-to-have,
    // not a precondition. On 2026-07-24 the Vercel CLI exited non-zero AFTER
    // deploying successfully; die() here killed steps 5-8, so the X thread and
    // Telegram had to be posted by hand and Discord never went out at all.
    // A cosmetic step must never cost us the announcement.
    spawnSync("vercel", ["env", "rm", "NEXT_PUBLIC_HOOD_LOOP_MINT", "production", "--yes"], { stdio: "ignore" });
    const add = spawnSync("vercel", ["env", "add", "NEXT_PUBLIC_HOOD_LOOP_MINT", "production"], { input: state.token!, encoding: "utf8" });
    if (add.status !== 0) warn(`vercel env add a échoué (non bloquant): ${add.stderr?.slice(-200)}`);
    else ok("NEXT_PUBLIC_HOOD_LOOP_MINT posée");
    info("déploiement prod (2-3 min)…");
    const dep = spawnSync("vercel", ["--prod", "--yes"], { encoding: "utf8" });
    if (dep.status !== 0) {
      warn(`vercel --prod a rendu ${dep.status} (non bloquant): ${(dep.stderr || dep.stdout)?.slice(-200)}`);
      info("un push git déclenche déjà un deploy — on vérifie le site en direct plutôt que le code de sortie.");
    }
    // The CLI's exit code lies (it deployed, then failed). Ask the SITE instead:
    // does the live token page serve this mint's market? That's the real check.
    const live = await siteServesHoodMint(state.token!);
    if (live) ok("prod vérifiée en direct — /token?p=loop&chain=hood sert le marché Pons");
    else warn("le site ne sert pas encore le mint Hood — vérifie le deploy après l'annonce (non bloquant)");
    state.siteDone = true; save();
  }

  // ── 5. PAUSE — test swap réel ───────────────────────────────────────────
  if (!state.tweetUrl) {
    await pause("Fais ton SWAP DE TEST réel sur looplabs.fun (page loop-hood) MAINTENANT — le thread dit « live », il faut que ce soit vrai.");
  }

  // ── 6. X THREAD ─────────────────────────────────────────────────────────
  step(6, "THREAD X");
  if (state.tweetUrl) info(`déjà posté: ${state.tweetUrl}`);
  else {
    // Resume-safe: ids posted on a prior run are persisted, so we skip them and
    // chain the next tweet onto the last one — never re-posting a public tweet.
    const posted = state.threadPostedIds ?? [];
    if (posted.length) info(`reprise: ${posted.length}/${thread.length} tweet(s) déjà postés — on continue`);
    for (let i = posted.length; i < thread.length; i++) {
      const e = thread[i];
      let mediaIds: string[] | undefined;
      if (e.imagePath) {
        const up = await uploadTweetMedia(new Uint8Array(fs.readFileSync(e.imagePath)),
          /\.png$/i.test(e.imagePath) ? "image/png" : "image/jpeg");
        if (!up.ok) die(`upload image (tweet ${i + 1}): ${up.error}`);
        mediaIds = [up.mediaId!];
      }
      const prevId = posted[posted.length - 1];
      const r = await sendTweet(e.text, prevId, { quoteTweetId: e.quoteTweetId, mediaIds });
      if (!r.ok) die(`tweet ${i + 1}: ${r.error} — ${i} posté(s); relance CE MÊME script pour reprendre au tweet ${i + 1}.`);
      // Persist BEFORE continuing, so a crash after posting never double-posts.
      posted.push(r.id!); state.threadPostedIds = posted; save();
      ok(`tweet ${i + 1}/${thread.length} → https://x.com/i/web/status/${r.id}`);
    }
    state.tweetUrl = `https://x.com/looplabsfun/status/${posted[0]}`; save();
  }
  ok(`tweet d'annonce: ${state.tweetUrl}`);

  const fill = (t: string) => t.replaceAll("{tweetUrl}", state.tweetUrl!).replaceAll("{token}", state.token!);

  // ── 7. TELEGRAM ─────────────────────────────────────────────────────────
  step(7, "TELEGRAM (channel)");
  if (state.telegramDone) info("déjà posté");
  else {
    const chat = process.env.TELEGRAM_CHAT_ID;
    if (!chat) die("TELEGRAM_CHAT_ID manquant");
    const r = await sendTelegramMessage(chat, fill(cfg.telegramHtml), undefined, "HTML");
    if (!r.ok) die(`telegram: ${r.error}`);
    state.telegramDone = true; save();
    ok("posté sur le channel — ÉPINGLE-LE (le bot n'a pas le droit de pin)");
  }

  // ── 8. DISCORD ──────────────────────────────────────────────────────────
  step(8, "DISCORD (#announcements)");
  if (state.discordDone) info("déjà posté");
  else {
    const ch = await findChannelId("announcements");
    if (!ch) die("channel #announcements introuvable");
    const r = await postToChannel(ch, { content: fill(cfg.discordText), allowed_mentions: { parse: [] } });
    if (!r.ok) die(`discord: ${r.error}`);
    state.discordDone = true; save();
    ok("posté dans #announcements");
  }

  console.log(`\n🎉 LANCEMENT COMPLET
  token   ${state.token}
  tx      ${state.txHash}
  tweet   ${state.tweetUrl}
  À toi : épingler le message Telegram · vérifier Axiom d'ici quelques minutes.
  Ensuite (moi) : bio X dual-chain, buybot Hood, bouton Collect fees, ledger 30/65/5 Hood.\n`);
})().catch((e) => { console.error("FAILED:", e?.message ?? e); process.exit(1); });
