import { EmailDeliveryError, type EmailMessage, type EmailProvider } from './provider.js';

export interface EmailJsSettings {
  serviceId: string;
  publicKey: string;
  privateKey: string;
  otpTemplateId: string;
  sharedTemplateId: string;
}

const notificationCopy = {
  task_assigned: ['Task Assigned', 'A task has been assigned to you.'],
  task_due_soon: ['Task Due Soon', 'A task assigned to you is due soon.'],
  task_overdue: ['Task Overdue', 'A task assigned to you is overdue.'],
  sprint_ending_soon: ['Sprint Ending Soon', 'A sprint is ending soon.'],
} as const;

export class EmailJsProvider implements EmailProvider {
  constructor(private readonly settings: EmailJsSettings, private readonly request: typeof fetch = fetch) {}

  async send(message: Readonly<EmailMessage>, signal: AbortSignal) {
    const template = message.template;
    if (!template || (template.kind === 'otp' && !/^\d{6}$/.test(template.otp))) {
      throw new EmailDeliveryError('permanent');
    }
    const email = message.recipient.email;
    let params: Record<string, string | boolean>;
    switch (template.kind) {
      case 'otp':
        params = { email, otp: template.otp };
        break;
      case 'invitation':
        params = {
          email, subject: "You've been invited to join a project on Kanbot",
          is_invitation: true, is_notification: false,
          inviter_name: template.inviterName, project_name: template.projectName,
          role: template.role === 'admin' ? 'Admin' : 'Member', invitation_url: template.url,
        };
        break;
      case 'notification': {
        const [title, body] = notificationCopy[template.type];
        params = {
          email, subject: 'Kanbot - ' + title, is_invitation: false, is_notification: true,
          notification_title: title, notification_message: body, action_url: template.url,
        };
        break;
      }
    }
    const response = await this.request('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        service_id: this.settings.serviceId,
        template_id: template.kind === 'otp' ? this.settings.otpTemplateId : this.settings.sharedTemplateId,
        user_id: this.settings.publicKey, accessToken: this.settings.privateKey, template_params: params,
      }),
    }).catch(() => { throw new EmailDeliveryError('unknown'); });

    if (response.status === 200) {
      if ((await response.text().catch(() => '')).trim() === 'OK') return;
      throw new EmailDeliveryError('unknown');
    }
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new EmailDeliveryError('temporary');
    if ([400, 401, 402, 403, 404, 422].includes(response.status)) throw new EmailDeliveryError('permanent');
    throw new EmailDeliveryError('unknown');
  }
}
