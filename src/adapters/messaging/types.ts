/** Outgoing WhatsApp messaging. One Graph API client serves simulator, meta_test and meta_live. */
export interface SendResult {
  wamid: string;
}

export interface MessagingProvider {
  sendText(to: string, body: string, replyToWamid?: string): Promise<SendResult>;
  sendTemplate(to: string, name: string, languageCode: string, bodyParams: string[]): Promise<SendResult>;
  /** Marks the customer's message as read and shows the typing indicator (one free call). */
  markReadWithTyping(wamid: string): Promise<void>;
  /** Marks the customer's message as read, without typing (used when no reply is needed). */
  markRead(wamid: string): Promise<void>;
}
