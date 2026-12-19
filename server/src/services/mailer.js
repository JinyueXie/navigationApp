// Mail adapter. The app only calls sendMail({ to, template, data }).
// SIMULATED: this assessment has no email provider, so messages go to an in-memory
// "dev outbox" (last 50) that the web app shows in development. In production this
// adapter would call SES / SendGrid / Postmark; the outbox endpoint is disabled there.
import { config } from '../config/index.js';

const outbox = [];
const MAX = 50;

const TEMPLATES = {
  verify_email: (d) => ({ subject: 'Confirm your email for Hariat Navigator', body: `Confirm your email: ${d.link}\nThis link expires in 24 hours.`, link: d.link }),
  password_reset: (d) => ({ subject: 'Reset your Hariat Navigator password', body: `Reset your password: ${d.link}\nThis link expires in 30 minutes. If you did not ask for this, ignore this email; your password is unchanged.`, link: d.link }),
  account_exists: () => ({ subject: 'Someone tried to register with your email', body: 'An account already exists for this email. If this was you, sign in or reset your password. If not, you can ignore this message.' }),
  new_sign_in: (d) => ({ subject: 'New sign-in to Hariat Navigator', body: `New sign-in from ${d.device}. If this was not you, reset your password and sign out other devices in Security settings.` }),
  password_changed: () => ({ subject: 'Your password was changed', body: 'Your password was changed and other devices were signed out. If this was not you, reset your password now.' }),
  mfa_changed: (d) => ({ subject: `Two-step verification ${d.enabled ? 'turned on' : 'turned off'}`, body: `Two-step verification was ${d.enabled ? 'turned on' : 'turned off'} for your account. If this was not you, reset your password now.` }),
  account_locked: () => ({ subject: 'Too many failed sign-in attempts', body: 'We paused sign-in to your account for 15 minutes after repeated failed attempts. If this was not you, consider changing your password.' }),
};

export async function sendMail({ to, template, data = {} }) {
  const t = TEMPLATES[template];
  if (!t) throw new Error(`Unknown mail template ${template}`);
  const msg = { id: crypto.randomUUID(), to, template, ...t(data), at: new Date().toISOString() };
  outbox.unshift(msg);
  outbox.length = Math.min(outbox.length, MAX);
  return { id: msg.id };
}

export const devOutboxEnabled = () => config.NODE_ENV !== 'production';
export const readOutbox = (to) => outbox.filter((m) => !to || m.to.toLowerCase() === String(to).toLowerCase());
