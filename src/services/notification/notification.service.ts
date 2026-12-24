import fs from 'fs';
import path from 'path';

import juice from 'juice';
import nodemailer from 'nodemailer';

import { Logger } from '../../logger';

import {
  NotificationConfig,
  EmailNotification,
  EmailContextValue,
  EmailScalar,
  User,
} from './config';

import { ConfigService } from '../config.service';

const isEmpty = (str: string) => !str?.length;

const escapeHtml = (value: EmailScalar) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

const isScalar = (value: EmailContextValue | undefined): value is EmailScalar =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean';

const applyConditionals = (
  html: string,
  values: Record<string, EmailContextValue>
) =>
  html.replace(
    /[ \t]*{{#if (\w+)}}\n?([\s\S]*?)[ \t]*{{\/if}}\n?/g,
    (_block, key: string, content: string) => (values[key] ? content : '')
  );

// Repeated rows are expanded before juice so their cells receive inlined
// styles. Inserted text is held back until after the single placeholder pass.
const expandEach = (
  html: string,
  values: Record<string, EmailContextValue>,
  protectedValues: string[]
) =>
  html.replace(
    /[ \t]*{{#each (\w+)}}\n?([\s\S]*?)[ \t]*{{\/each}}\n?/g,
    (_block, key: string, content: string) => {
      const items = values[key];
      if (!Array.isArray(items)) return '';
      return items
        .map((item) =>
          content.replace(/{{(\w+)}}/g, (_placeholder, prop: string) => {
            const value = item[prop];
            if (!isScalar(value)) return '';
            const token = `%%V${protectedValues.length}%%`;
            protectedValues.push(escapeHtml(value));
            return token;
          })
        )
        .join('');
    }
  );

export class NotificationService {
  private notifyConfig: NotificationConfig;
  constructor(private readonly config: ConfigService) {
    this.notifyConfig = this.config.getConfig().notification;
  }

  private templateToContent(
    to: User,
    templateName: string,
    context: EmailNotification['context'] = {}
  ) {
    const { logger } = this;
    const name = isEmpty(to.name) ? 'Portal User' : to.name;

    logger.debug('Notification triggered [%s] %j', name, to);
    const values: Record<string, EmailContextValue> = { name, ...context };
    // {{#if key}}...{{/if}} blocks are kept only when the context value is truthy.
    // Conditionals are not nested: a block ends at the next {{/if}}.
    const protectedValues: string[] = [];
    const html = expandEach(
      applyConditionals(
        fs.readFileSync(
          path.resolve(__dirname, `templates/${templateName}.html`),
          'utf8'
        ),
        values
      ),
      values,
      protectedValues
    );
    // Mail clients ignore linked stylesheets, so a template's companion .css
    // file is inlined into style attributes before values are substituted
    const stylesheet = path.resolve(__dirname, `templates/${templateName}.css`);
    const inlined = fs.existsSync(stylesheet)
      ? juice.inlineContent(html, fs.readFileSync(stylesheet, 'utf8'))
      : html;
    // Outlook applies :focus only to type selectors and may drop head styles.
    // The only links in this template are the buttons.
    const focusStyle =
      '<style type="text/css">a:focus{outline:2px solid #013366 !important;outline-offset:2px !important;box-shadow:0 0 0 2px #ffffff !important;}</style>';
    const template =
      templateName === 'connection-rqst'
        ? inlined
            .replace('</head>', `${focusStyle}</head>`)
            .replace(/<body\b[^>]*>/, (openTag) => `${openTag}${focusStyle}`)
        : inlined;
    // Single pass so substituted values can never introduce new placeholders
    const substituted = template.replace(/{{(\w+)}}/g, (placeholder, key) => {
      if (!Object.prototype.hasOwnProperty.call(values, key)) return placeholder;
      const value = values[key];
      return isScalar(value) ? escapeHtml(value) : placeholder;
    });
    return substituted.replace(
      /%%V(\d+)%%/g,
      (_token, index: string) => protectedValues[Number(index)] ?? ''
    );
  }

  public async notify(user: User, email: EmailNotification) {
    const { logger } = this;
    try {
      if (!this.notifyConfig.enabled) {
        return;
      }

      //we don't notify the active user at all as they made the change
      var emailContent = this.templateToContent(
        user,
        email.template,
        email.context
      );

      var transportOpts = {
        host: this.notifyConfig.host,
        port: this.notifyConfig.port,
        secure: this.notifyConfig.secure,
        tls: { rejectUnauthorized: true },
        auth: { user: null as any, pass: null as any },
      };

      if (!this.notifyConfig.secure) {
        transportOpts['tls'] = {
          rejectUnauthorized: false,
        };
      }

      if (this.notifyConfig.user !== '' && this.notifyConfig.pass !== '') {
        transportOpts['auth'] = {
          user: this.notifyConfig.user,
          pass: this.notifyConfig.pass,
        };
      }

      var transporter = nodemailer.createTransport(transportOpts);

      var mailOptions = {
        from: this.notifyConfig.from,
        to: user.email,
        subject: email.subject,
        html: emailContent,
      };

      await transporter.sendMail(mailOptions);

      logger.info('[SUCCESS] Notification sent to ' + user.email);

      // , function (error : any, info : any) {
      //     if (error) {
      //         this.logger.error("Error sending email to " + mailOptions.to, error);
      //         return;
      //     }
      //     this.logger.debug("Email sent: " + info.response);
      // })
    } catch (err) {
      logger.error('[FAILED] Notification to %s failed - %s', user.email, err);
    }
  }

  logger = Logger('notification.service');
}
