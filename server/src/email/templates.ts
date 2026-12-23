import type { EmailAddress, EmailMessage } from './provider.js';

function escapeHtml(value: string) {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (character) => entities[character]!);
}

export function verificationMessage(sender: EmailAddress, recipient: EmailAddress,
  code: string, purpose: 'registration' | 'account'): EmailMessage {
  const subject = purpose === 'registration' ? 'Finish creating your Kanbot account' : 'Verify your Kanbot email address';
  const instruction = purpose === 'registration' ? 'Enter this code in your Kanbot registration.' :
    'Enter this code in the Kanbot session that requested it.';
  const expiration = 'This code expires 10 minutes after the first request. Do not share it. If you did not request it, ignore this email.';
  return {
    template: { kind: 'otp', otp: code },
    sender, recipient, subject,
    text: 'Kanbot\n\nVerification code: ' + code + '\n\n' + instruction + '\n\n' + expiration,
    html: '<h1>Kanbot</h1><p>Verification code: <strong>' + escapeHtml(code) + '</strong></p><p>' +
      instruction + '</p><p>' + expiration + '</p>',
  };
}

export function projectInvitationMessage(sender: EmailAddress, recipient: EmailAddress, link: URL,
  fields: { projectName: string; inviterName?: string; role: 'admin' | 'member' }): EmailMessage {
  const from = fields.inviterName ?? 'A project manager';
  const instruction = 'Sign in with the invited email address and verify it before accepting or declining.';
  const invitation = from + ' invited you to ' + fields.projectName + ' as a ' + fields.role + '.';
  return {
    template: { kind: 'invitation', inviterName: from, projectName: fields.projectName, role: fields.role, url: link.href },
    sender, recipient, subject: 'Kanbot project invitation',
    text: 'Kanbot\n\n' + invitation + '\n' + instruction + '\n\nView Invitation: ' + link.href +
      '\n\nThis invitation expires after seven days.',
    html: '<h1>Kanbot</h1><p>' + escapeHtml(invitation) + '</p><p>' + instruction +
      '</p><p><a href="' + escapeHtml(link.href) + '">View Invitation</a></p><p>This invitation expires after seven days.</p>',
  };
}
