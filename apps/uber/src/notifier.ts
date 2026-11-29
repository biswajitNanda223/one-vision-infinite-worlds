/** Port for push/WebSocket delivery. Production: APNs/FCM + a WebSocket gateway. */
export interface Notifier {
  notify(userId: string, event: { type: string; tripId: string }): void;
}

export class RecordingNotifier implements Notifier {
  readonly sent: { userId: string; type: string; tripId: string }[] = [];
  notify(userId: string, event: { type: string; tripId: string }): void {
    this.sent.push({ userId, ...event });
  }
}
