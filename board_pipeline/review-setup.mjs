// Операторский допуск L2-ревью: утверждённый критик,
// файлы скиллов по каноническим путям и независимость триады. Выделено из
// run-isolated, чтобы детерминированные тесты проверяли реальный путь
// политики без подъёма всего контроллера.
import { isSolReviewer } from './model-retirement.mjs';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { agyKeyringEnrolled, defaultReviewRoles, isDevinReview, isLegacyPiReview, isNeonArbiter, isNeonReview,
  isReviewSkillList, NEON_PI_ARBITER, OPUS_ARBITER } from './review-policy.mjs';
import { l2CriticSpec } from './review-runner.mjs';
import * as workerSelector from './worker-selector.mjs';

export async function operatorReviewSetup(policy, { env = process.env } = {}) {
  const configured = policy.profiles?.[policy.route.checkProfile]?.review;
  const roles = defaultReviewRoles(env);
  const explicitDevin = configured?.provider === 'devin' || configured?.provider === 'acp-devin';
  const critic = explicitDevin
    ? (l2CriticSpec(configured) ?? { ...configured })
    : { ...roles.critic, ...(configured ?? {}) };
  const neon = isNeonReview(critic);
  const devin = isDevinReview(critic);
  // Явно выбранный Neon допускается профилем; его fail-closed без
  // зачисленного keyring остаётся у транспорта — agy_keyring_item_not_enrolled,
  // ослабления нет.
  const arbiter = policy.arbiter ?? (neon ? OPUS_ARBITER : NEON_PI_ARBITER);
  if ([critic, arbiter].some(isSolReviewer)) throw new Error('sol_reviewer_forbidden');
  if (!neon && !devin && !isLegacyPiReview(critic)) throw new Error('Review profile is not approved');
  if (neon && (!isNeonArbiter(arbiter) || policy.route.taskId !== undefined || policy.policyDigest !== undefined)) {
    throw new Error('Neon requires a subject-bound queue route, fingerprinted policy and an approved arbiter');
  }
  // Незакреплённый список навыков Neon-критика: дефолт наследует все
  // допустимые привязки оператора (reviewSkillFiles) и фиксируется в самом
  // критике — пустой набор остаётся fail-closed 'Invalid review skill binding'.
  const bound = Object.keys(policy.reviewSkillFiles ?? {}).filter(skill => isReviewSkillList([skill]));
  if (critic.skills === undefined && neon && bound.length) critic.skills = bound;
  const skills = critic.skills;
  if ((neon || skills !== undefined) && !isReviewSkillList(skills)) throw new Error('Invalid review skill binding');
  const skillPaths = await Promise.all((skills ?? []).map(skill => {
    const path = policy.reviewSkillFiles?.[skill];
    if (!isAbsolute(path ?? '')) throw new Error(`Missing operator review skill: ${skill}`);
    return realpath(path);
  }));
  workerSelector.assertTriadIndependent(
    { executor: policy.bb, critic, arbiter },
    { allowSameFamily: workerSelector.policyAllowsSameFamily(policy) },
  );
  return { critic, arbiter, neon, devin, skills: skills ?? [], skillPaths };
}

// Триада попытки поверх resolveTriad (Board #1666 DF-OPS-1.5 r2). Два
// дополнительных правила к прозрачному откату routed.selected:
// 1. Навыки Neon-критика — операторская привязка из допуска setup: спеки
//    allowlist/скоркарда их не несут, и без возврата привязки acceptHeld
//    отклонит профиль приёмки (denied / review_profile_not_approved).
// 2. Явно выбранный или выбранный роутингом Neon без зачисленного
//    DF_AGY_KEYRING_ITEM — fail-closed agy_keyring_item_not_enrolled до
//    spawn: подмена другим критиком не допускается.
export function pinAttemptTriad({ routed, reviewSetup, env = process.env } = {}) {
  if (routed?.outcome === 'rejected') return { outcome: 'rejected', reason: routed.reason };
  const critic = routed.selected.critic ?? reviewSetup.critic;
  const arbiter = routed.selected.arbiter ?? reviewSetup.arbiter;
  if ([critic, arbiter].some(isSolReviewer)) return { outcome: 'rejected', reason: 'sol_reviewer_forbidden' };
  const criticSpec = l2CriticSpec(critic,
    { defaultReasoningLevel: reviewSetup.critic?.reasoningLevel });
  const neonCritic = isNeonReview(criticSpec);
  const devinCritic = isDevinReview(criticSpec);
  const configuredNeon = isNeonReview(l2CriticSpec(reviewSetup.critic));
  if ((neonCritic || configuredNeon) && !agyKeyringEnrolled(env)) {
    return { outcome: 'rejected', reason: 'agy_keyring_item_not_enrolled' };
  }
  const skills = reviewSetup.critic?.skills;
  const pinnedCritic = (neonCritic || devinCritic) && critic.skills === undefined && Array.isArray(skills) && skills.length
    ? { ...critic, skills } : critic;
  return { plan: routed.plan, critic: pinnedCritic, arbiter };
}
