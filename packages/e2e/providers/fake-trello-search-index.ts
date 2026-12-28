/** Imitates a Trello search index that lags: the board feed reports cards, search omits them. */
export class FakeTrelloSearchIndex {
  private stalled = false;

  /** Keep every card out of `/search`. */
  stall(): void {
    this.stalled = true;
  }

  /** List cards again, without adding a board action. */
  catchUp(): void {
    this.stalled = false;
  }

  /** `cards` as search currently sees them. */
  visible<T>(cards: T[]): T[] {
    return this.stalled ? [] : cards;
  }
}
