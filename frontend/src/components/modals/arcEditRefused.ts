/**
 * Thrown by an arc panel's `onSave` when the change is refused for a reason
 * the user can act on (the new range would leave an event or a child arc
 * outside it). The panel shows its message where the range is edited, instead
 * of a "try again" that could not succeed.
 */
export class ArcEditRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArcEditRefused'
  }
}
