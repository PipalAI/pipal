export {};

declare global {
  interface Window {
    markdownFixture: {
      update: (text: string) => void;
      full: (text: string) => string;
      compareStream: (text: string, offsets: number[]) => object | null;
    };
  }
}
