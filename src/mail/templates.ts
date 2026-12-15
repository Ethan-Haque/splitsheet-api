export type MailContent = { subject: string; html: string; plain: string }

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Trip and display names are user-typed; none of it may become markup. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!)
}

/** Subjects are a single header line; a pasted newline must not split it. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

type Layout = {
  heading: string
  /** Paragraphs as plain text; escaped here, never by callers. */
  paragraphs: string[]
  action: { label: string; url: string }
  footnote: string
}

/**
 * One table-based, inline-styled shell for every message: mail clients strip
 * <style> blocks and ignore most layout CSS, so this is the portable subset.
 */
function render({ heading, paragraphs, action, footnote }: Layout): {
  html: string
  plain: string
} {
  const url = escapeHtml(action.url)
  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:32px 16px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;padding:32px">
<tr><td>
<p style="margin:0 0 24px;font-size:14px;font-weight:600;color:#71717a">Splitsheet</p>
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3">${escapeHtml(heading)}</h1>
${paragraphs.map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.5">${escapeHtml(p)}</p>`).join('\n')}
<p style="margin:24px 0"><a href="${url}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:8px">${escapeHtml(action.label)}</a></p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#71717a">Or paste this link into your browser:<br><a href="${url}" style="color:#52525b;word-break:break-all">${url}</a></p>
<p style="margin:24px 0 0;font-size:13px;line-height:1.5;color:#a1a1aa">${escapeHtml(footnote)}</p>
</td></tr></table>
</td></tr></table>
</body></html>`
  const plain = [
    heading,
    '',
    ...paragraphs.flatMap((p) => [p, '']),
    `${action.label}: ${action.url}`,
    '',
    footnote,
  ].join('\n')
  return { html, plain }
}

export function verifyEmailMail(displayName: string, url: string): MailContent {
  return {
    subject: 'Confirm your email for Splitsheet',
    ...render({
      heading: `Welcome, ${displayName}`,
      paragraphs: ['Confirm your email address to finish setting up your Splitsheet account.'],
      action: { label: 'Confirm email', url },
      footnote:
        'This link expires in 24 hours. If you didn’t create a Splitsheet account, you can ignore this email.',
    }),
  }
}

export function passwordResetMail(displayName: string, url: string): MailContent {
  return {
    subject: 'Reset your Splitsheet password',
    ...render({
      heading: 'Reset your password',
      paragraphs: [
        `Hi ${displayName}, someone asked to reset the password for your Splitsheet account.`,
        'Choosing a new password signs you out everywhere else.',
      ],
      action: { label: 'Choose a new password', url },
      footnote:
        'This link expires in 1 hour. If you didn’t ask for a reset, ignore this email — your password stays the same.',
    }),
  }
}

export function tripInviteMail(inviterName: string, tripName: string, url: string): MailContent {
  return {
    subject: oneLine(`${inviterName} invited you to "${tripName}" on Splitsheet`),
    ...render({
      heading: `Join "${tripName}"`,
      paragraphs: [
        `${inviterName} is tracking the trip "${tripName}" on Splitsheet and added you.`,
        'Open the link to claim your spot — your share of the expenses is already waiting.',
      ],
      action: { label: 'Join the trip', url },
      footnote: `You got this because ${inviterName} entered your email address. If you weren’t expecting it, you can ignore it.`,
    }),
  }
}

export function addedToTripMail(adderName: string, tripName: string, url: string): MailContent {
  return {
    subject: oneLine(`${adderName} added you to "${tripName}"`),
    ...render({
      heading: `You’re on "${tripName}"`,
      paragraphs: [`${adderName} added you to the trip "${tripName}" on Splitsheet.`],
      action: { label: 'Open the trip', url },
      footnote: 'You got this because you and the sender are friends on Splitsheet.',
    }),
  }
}

export function paymentReminderMail(
  fromName: string,
  tripName: string,
  amount: string,
  payInfo: string | null,
  url: string,
): MailContent {
  return {
    subject: oneLine(`${fromName} sent a reminder: ${amount} for "${tripName}"`),
    ...render({
      heading: `You owe ${fromName} ${amount}`,
      paragraphs: [
        `${fromName} sent a friendly reminder that the settle-up plan for "${tripName}" has you paying them ${amount}.`,
        ...(payInfo ? [`How to pay ${fromName}: ${oneLine(payInfo)}`] : []),
        'Once you’ve paid, mark it paid on the trip so they can confirm it.',
      ],
      action: { label: 'Open the trip', url },
      footnote: `You got this because you and ${fromName} are on "${tripName}" together. A member can send one reminder a day.`,
    }),
  }
}
