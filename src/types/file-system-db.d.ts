declare module 'file-system-db' {
  export default class FSDB<T> {
    readonly path: string;
    constructor(path: string);
    all(): { ID: string; data: T }[];
    set(id: string, data: T): void;
    delete(id: string): void;
  }
}
