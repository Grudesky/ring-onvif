import type { Subscription } from "rxjs";

export class Subscribed {
  private readonly subscriptions: Subscription[] = [];
  private closed = false;

  public addSubscriptions(...subscriptions: Subscription[]) {
    if (this.closed) {
      subscriptions.forEach((subscription) => subscription.unsubscribe());
    } else {
      this.subscriptions.push(...subscriptions);
    }
  }

  protected unsubscribe() {
    this.closed = true;
    this.subscriptions.forEach((subscription) => subscription.unsubscribe());
    this.subscriptions.length = 0;
  }
}
