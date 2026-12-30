// The contract between the interface and the core. Change this file and the Rust code in the same commit.
// See docs/spec.md for the behaviour.

/** A position in the source content. Offsets are UTF-16 offsets in the plain text of the unit. */
export interface Place {
  unit: string;
  start: number;
  end: number;
  quote: string;
}

// ---- Books ----

export interface Book {
  id: string;
  title: string;
  author: string;
  language: string;
  description?: string;
  /** A path for `resourceUrl`. Not set while the image is still on another device. */
  cover?: string;
  groupId?: string;
  /** The content pack for this book. */
  packId?: string;
  addedAt: number;
  /** The time when the user pinned the book. At most 5 books have it. */
  pinnedAt?: number;
  /** The last reading on any device. `library.list` also counts an opening on this device. */
  openedAt?: number;
  /** From 0 to 1. */
  progress: number;
  /** `false` while the file is still on another device. */
  ready: boolean;
  /** The file is not here yet, and this device gets it by itself. */
  coming: boolean;
}

export interface DeletedBook {
  id: string;
  title: string;
  author: string;
}

export interface TocItem {
  title: string;
  unit: string;
  /** The offset of the target in the unit. */
  start: number;
  children: TocItem[];
}

export interface BookDetail {
  book: Book;
  /** The reading order. `length` is the UTF-16 length of the plain text. */
  units: { unit: string; length: number; title?: string }[];
  toc: TocItem[];
  place?: Place;
  /** `rtl` books turn pages from right to left. */
  direction: "ltr" | "rtl";
}

export interface UnitContent {
  /** Clean HTML of the body. Images and links have the attributes `data-src` and `data-unit` + `data-start`, or `data-href` for a web link. */
  html: string;
  /** Clean CSS of the book. Fonts and images have the form `url("paige:<path>")`. */
  css: string;
  language?: string;
}

export interface SearchHit {
  place: Place;
  before: string;
  after: string;
}

// ---- Library ----

export interface Group {
  id: string;
  name: string;
  order: number;
}

export interface OnlineBook {
  /** The source of the book: `gutenberg`, `web` or the ID of an OPDS source. */
  sourceId: string;
  title: string;
  author: string;
  language?: string;
  description?: string;
  coverUrl?: string;
  /** An address of an EPUB file. Not set for a catalog folder. */
  downloadUrl?: string;
  /** An address of another catalog page. */
  catalogUrl?: string;
}

export interface OnlinePage {
  items: OnlineBook[];
  next?: string;
}

/** What the AI found on the web. `page` is the page with the file, or the page where the user can buy or borrow the book. */
export type WebBook = { kind: "epub" | "store"; book: OnlineBook; page: string } | { kind: "none" };

export interface Source {
  id: string;
  name: string;
  url: string;
  hasPassword: boolean;
}

export interface BookInfo {
  title: string;
  author: string;
  description?: string;
  coverUrl?: string;
  year?: number;
}

// ---- Notes ----

export type HighlightColor = "yellow" | "green" | "blue" | "pink";

export interface Highlight {
  id: string;
  bookId: string;
  place: Place;
  color: HighlightColor;
  note: string;
  createdAt: number;
}

export interface NoteDraft {
  /** The highlight, if the note is not new. */
  id?: string;
  place: Place;
  color: HighlightColor;
  note: string;
  /** The highlight when the user started to write. A difference to the current one means that the note changed after that. */
  saved?: { note: string; color: HighlightColor };
}

export interface Bookmark {
  id: string;
  bookId: string;
  place: Place;
  title: string;
  createdAt: number;
}

// ---- Dictionary ----

export interface DictionaryEntry {
  /** The basic form of the word: "go" for "went". */
  word: string;
  /** One line for each kind of word. */
  chinese: string[];
  /** Empty for a word such as "the". */
  english: string[];
}

// ---- AI ----

/** How long a model thinks. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** A model of a program on this computer. */
export interface AiModel {
  /** Not set if the program did not tell its models. The program then decides. */
  id?: string;
  /** The full name behind a short `id`. The user can have chosen it when the program was older. */
  fullName?: string;
  name: string;
  isDefault: boolean;
  efforts: Effort[];
  /** The level without a choice. Not set for a model without levels. */
  effort?: Effort;
}

/** Without `model` or `effort`, the program decides. They are only for questions, not for translations. */
export type AiSource =
  | { type: "claude"; model?: string; effort?: Effort }
  | { type: "codex"; model?: string; effort?: Effort }
  | { type: "agy"; model?: string; effort?: Effort }
  | { type: "anthropic"; model: string }
  | { type: "openai"; baseUrl: string; model: string };

/** What this device can choose on the computer that answers its questions. */
export interface AiOffer {
  claude: boolean;
  codex: boolean;
  agy: boolean;
  selected?: AiSource;
  recent: AiSource[];
  models: { claude: AiModel[]; codex: AiModel[]; agy: AiModel[] };
}

/** Who answers: this device, another computer of the user, or nobody now. */
export interface AiRoute {
  via: "local" | "computer" | "none";
  /** The name of the service or the computer. With `none`, a computer that is online but has no AI. */
  name?: string;
}

/** A point in a book. It has no text of the book. */
export interface ReadingPoint {
  unit: string;
  start: number;
  /** The end of the page. A lookup for an answer stops there. */
  end?: number;
  /** From 0 to 1 for the whole book. */
  progress: number;
}

export interface Question {
  /** Replies point to the first record. A quote points to an answer in the same topic. */
  topicId?: string;
  quoteId?: string;
  /** The highlight whose note went to the model with this question. */
  highlightId?: string;
  /** True only for a tap on a reaction button. */
  reaction?: boolean;
  /** The message of a day has the ID `daily/` with the date. Its question is empty. */
  id: string;
  /** Empty for a conversation that is not about one book. */
  bookId: string;
  /** Not set for a question about the whole book. */
  place?: Place;
  /** The page of the user at the time of the question. */
  here?: ReadingPoint;
  /** How far the user had read then: the later of `here` and the saved place. The answer tells nothing after it. */
  readTo?: ReadingPoint;
  question: string;
  answer: string;
  status: "answering" | "done" | "queued" | "failed" | "stopped";
  errorCode?: string;
  /** Who answered, for example "Claude" or "MacBook Pro · Claude". */
  answeredBy?: string;
  /** The books that gave more text for the answer. The app read them because the AI asked for it. */
  lookedUp?: { bookId: string; title: string }[];
  createdAt: number;
}

// ---- Translation ----

/** `place` is the paragraph in the book. */
export interface TranslatedParagraph {
  place: Place;
  text: string;
}

export interface TranslationState {
  /** `false` for a book without Latin text, such as a Chinese book. */
  available: boolean;
  /** `waiting`: no computer works on it now. `done`: the whole book is ready. */
  status: "off" | "waiting" | "working" | "failed" | "done";
  /** The computer that works on it, or had the error. */
  computer?: string;
  errorCode?: string;
  /** The parts of the whole book. */
  done: number;
  total: number;
  /** Some paragraphs are ready. The page of the user is ready before its part. */
  hasText: boolean;
}

export interface FinishedTranslation {
  bookId: string;
  title: string;
}

// ---- Plugins ----

/** A text of the author of a plugin in the languages of the interface. */
export interface LocalText {
  zh: string;
  en: string;
}

/** `marks`: a line below words. `below`: text below a paragraph. `list`: a list in the panel of the plugin. */
export type PluginDisplay = "marks" | "below" | "list";

/** See plugins/README.md. */
export interface Plugin {
  id: string;
  version: number;
  name: LocalText;
  description: LocalText;
  author: string;
  icon: "plugin" | "people" | "place" | "idea" | "time";
  /** Empty for all books. */
  languages: string[];
  show: PluginDisplay[];
  /** The task for the AI. */
  prompt: string;
  /** It is a part of the app and cannot be removed. */
  official: boolean;
}

export interface BookPlugin extends Plugin {
  on: boolean;
  /** The same as in `TranslationState`. */
  status: TranslationState["status"];
  computer?: string;
  errorCode?: string;
  done: number;
  total: number;
  hasItems: boolean;
  /** The results are from a version of the plugin with another task. */
  changed: boolean;
}

export interface BookPlugins {
  /** The switch of the translation. */
  translation: boolean;
  /** The plugins that fit the language of this book. */
  plugins: BookPlugin[];
}

export interface PluginItem {
  pluginId: string;
  /** The words in the book. */
  place: Place;
  /** Can be empty. */
  title: string;
  text: string;
}

// ---- Learning ----

export interface Chapter {
  id: string;
  title: string;
  units: string[];
  /** The story before this chapter. Empty for the first chapter. */
  recap: string;
  ideas: { title: string; text: string; place?: Place }[];
}

export interface Exercise {
  id: string;
  bookId: string;
  chapterId: string;
  type: "choice" | "open";
  question: string;
  options?: string[];
  /** The index of the correct option, or the reference answer. */
  answer: number | string;
  explanation: string;
  place?: Place;
}

export interface Pack {
  id: string;
  title: string;
  chapters: Chapter[];
}

export interface ReadingDay {
  /** The local date of the user, such as `2026-01-31`. */
  date: string;
  seconds: number;
  /** The longest time first. */
  books: { bookId: string; seconds: number }[];
}

export interface BookLearning {
  bookId: string;
  chapters: {
    id: string;
    title: string;
    read: boolean;
    exercises: number;
    answered: number;
  }[];
  questions: number;
  correct: number;
  /** Exercises that wait for a review now. */
  due: number;
  /** Exercises whose last answer was wrong. */
  weak: number;
}

// ---- Devices ----

export type AppState =
  /** The data did not open, or the app ends. */
  | { status: "closed" }
  | {
      status: "open";
      libraryId: string;
      /** The name of this device in its records. It is not the ID in the list of the devices. */
      deviceId: string;
      /** `true` during the first run on this device. */
      firstRun: boolean;
      /** `true` after another device removed this one. */
      removed: boolean;
    };

export interface Device {
  id: string;
  name: string;
  computer: boolean;
  current: boolean;
  online: boolean;
  lastSeenAt?: number;
}

export interface SyncState {
  status: "idle" | "syncing" | "offline" | "failed";
  lastSyncAt?: number;
  errorCode?: string;
}

/** The files of the books on this device. */
export interface BookProgress {
  /** The number of books that this device gets, but does not have yet. */
  missing: number;
  /** The current download, or the last one if it stopped before its end. */
  download?: {
    bookId: string;
    /** The name of the other device. */
    from: string;
    done: number;
    size: number;
    /** Bytes in a second. */
    speed: number;
    active: boolean;
  };
}

type None = Record<string, never>;

export interface ShellState {
  /** The app goes on after its window closes. */
  keepRunning: boolean;
  /** `false` if the system has no tray. Then the app always ends with its window. */
  canKeepRunning: boolean;
  /** The system starts the app without a window when the user logs in. */
  startAtLogin: boolean;
}

/** A new version of the app on a computer. */
export interface UpdateState {
  /** `ready`: the app must only start again, or the user must agree to the installation. */
  status: "none" | "ready" | "installing" | "failed";
  version: string | null;
}

export type VoiceProvider = "elevenlabs" | "soniox" | "doubao" | "aliyun" | "tencent" | "iflytek";
export interface VoiceSettings {
  enabled: boolean;
  provider: VoiceProvider;
  hasKey: boolean;
  /** The other devices of the user can get the key. An older app saved its keys only on this device. */
  shared: boolean;
  /** `false` before the first choice on this device. `provider` can then change when a key arrives. */
  chosen: boolean;
}

export interface Commands {
  /** Before the first choice on this device, `provider` is the one of the last shared key. */
  "ai.voice": { args: None; result: VoiceSettings };
  /** The switch and the provider stay on this device. The other devices get a new key, and also delete a shared key. `share` shares a saved key. */
  "ai.setVoice": {
    args: { enabled: boolean; provider: VoiceProvider; key?: string; appId?: string; accessId?: string; deleteKey?: boolean; share?: boolean };
    result: VoiceSettings;
  };
  "ai.voiceToken": { args: { provider: VoiceProvider }; result: string };
  "ai.startVoice": { args: { provider: VoiceProvider }; result: string };
  "ai.voiceChunk": { args: { id: string; audio: string; last: boolean }; result: string };
  "ai.cancelVoice": { args: { id: string }; result: null };
  "library.list": { args: None; result: Book[] };
  "library.update": { args: { id: string; title?: string; author?: string; description?: string; groupId?: string | null; pinned?: boolean }; result: Book };
  /** Keeps the progress, the notes, the questions and the learning records, unless `everything` is set. It also works for deleted books. */
  "library.delete": { args: { ids: string[]; everything?: boolean }; result: null };
  /** The deleted books that still have records. The import of the same file brings a book back. */
  "library.deleted": { args: None; result: DeletedBook[] };
  "library.groups": { args: None; result: Group[] };
  "library.saveGroup": { args: { id?: string; name: string }; result: Group };
  /** Keeps the books of the group. */
  "library.deleteGroup": { args: { id: string }; result: null };

  /** `sourceId` "gutenberg", or an OPDS source. `url` opens a catalog page or the next page. */
  "sources.search": { args: { sourceId: string; query?: string; url?: string }; result: OnlinePage };
  /**
   * The AI program of this computer finds one book on the web. The result is `null` if this device has no such program.
   * A new search stops the last one, which then fails with the code `cancelled`.
   */
  "sources.find": { args: { query: string }; result: WebBook | null };
  /** Stops the search of `sources.find`. */
  "sources.stopFind": { args: None; result: null };
  /** Downloads and imports. Sends the event `sources.progress`. */
  "sources.download": { args: { book: OnlineBook }; result: Book };
  /** Stops a running download. `sources.download` then fails with the code `cancelled`, and nothing stays. */
  "sources.cancel": { args: { downloadUrl: string }; result: null };
  /**
   * Loads a cover as a `data:` address. The interface loads nothing from outside addresses itself.
   * `sourceId` is the source of the book, or "openLibrary" for `BookInfo`. Only covers from an earlier result are permitted.
   */
  "sources.cover": { args: { sourceId: string; url: string }; result: string };
  "sources.list": { args: None; result: Source[] };
  /** Without `username` or `password`, the saved one stays if the server is the same. Two empty texts delete the login. */
  "sources.save": { args: { id?: string; name: string; url: string; username?: string; password?: string }; result: Source };
  "sources.delete": { args: { id: string }; result: null };
  "sources.lookup": { args: { title: string; author: string }; result: BookInfo[] };
  "sources.applyInfo": { args: { bookId: string; info: BookInfo }; result: Book };

  "book.open": { args: { id: string }; result: BookDetail };
  "book.unit": { args: { id: string; unit: string }; result: UnitContent };
  "book.search": { args: { id: string; query: string }; result: SearchHit[] };
  /** `progress` is from 0 to 1. */
  "book.savePlace": { args: { id: string; place: Place; progress: number }; result: null };

  /** Adds reading time to a day of the user, such as `2026-01-31`. */
  "reading.add": { args: { date: string; bookId: string; seconds: number }; result: null };
  /** The days with reading time on all devices, the oldest first. */
  "reading.days": { args: None; result: ReadingDay[] };

  "notes.list": { args: { bookId?: string }; result: { highlights: Highlight[]; bookmarks: Bookmark[] } };
  "notes.saveHighlight": { args: { id?: string; bookId: string; place: Place; color: HighlightColor; note: string }; result: Highlight };
  "notes.saveBookmark": { args: { bookId: string; place: Place; title: string }; result: Bookmark };
  /** Keeps the text of a note that is not saved yet, on this device. An empty note removes it. `notes.saveHighlight` also removes it. */
  "notes.saveDraft": { args: NoteDraft & { bookId: string }; result: null };
  "notes.drafts": { args: { bookId: string }; result: NoteDraft[] };
  "notes.delete": { args: { kind: "highlight" | "bookmark"; id: string }; result: null };
  /** Brings a deleted note back with the same ID, on all devices. */
  "notes.restore": { args: { kind: "highlight"; item: Highlight } | { kind: "bookmark"; item: Bookmark }; result: null };

  /** `computer` is `false` on a phone. A phone has no programs, so its source is an API. It answers after the computer. */
  "ai.sources": {
    args: None;
    result: {
      computer: boolean;
      claude: boolean;
      codex: boolean;
      agy: boolean;
      selected?: AiSource;
      /** On a phone: its API answers, also while a computer is online. */
      phoneFirst: boolean;
      /** The last choice of each program and of each service. */
      recent: AiSource[];
      /** All saved keys, also of sources that are not selected now. */
      keys: { id: string; name: string }[];
    };
  };
  /** Starts the programs to read their models. A program that is not installed has none. */
  "ai.models": { args: None; result: { claude: AiModel[]; codex: AiModel[]; agy: AiModel[] } };
  /** The models of a service, for the settings. `model` can be empty. Without `key`, it uses the saved key. */
  "ai.apiModels": { args: { source: AiSource; key?: string }; result: string[] };
  /** The models of the computer that answers. `null` without a computer, or if its app is older. */
  "ai.remote": { args: None; result: AiOffer | null };
  /** Changes the choice of that computer. An API must be one of `recent`. */
  "ai.selectRemote": { args: { source: AiSource }; result: null };
  /**
   * `key` is only for the API types. It goes to the key store of the system. With `share` or a new key, the other devices
   * of the user get the service, its model and its key. `null` on a phone also empties `recent` until the next sync.
   * `phoneFirst` is for a phone: its API then answers, also while a computer is online.
   */
  "ai.select": {
    args: { source: AiSource | null; key?: string; share?: boolean; phoneFirst?: boolean };
    result: null;
  };
  /** Only on a phone. The computer answers first again, and the API of the phone stays for the time without it. */
  "ai.computerFirst": { args: None; result: null };
  /** Without its key, a public service is not selected any more. The other devices also delete a shared key. */
  "ai.deleteKey": { args: { id: string }; result: null };
  /** Sends a very short question to the selected source. Fails with the code of the problem. */
  "ai.test": { args: None; result: { name: string } };
  /** `wholeBook` is for a translation or a plugin. Only a computer does this work. */
  "ai.route": { args: { wholeBook?: boolean }; result: AiRoute };
  /** The event `ai.answer` brings the text. Only a new topic without a book uses the shelf and recent notes. */
  "ai.ask": {
    args: {
      bookId?: string;
      place?: Place;
      here?: ReadingPoint;
      question: string;
      topicId?: string;
      quoteId?: string;
      /** Also sends the note of this highlight. */
      highlightId?: string;
      reaction?: boolean;
    };
    result: Question;
  };
  "ai.stop": { args: { id: string }; result: null };
  "ai.retry": { args: { id: string }; result: Question };
  "ai.questions": { args: { bookId?: string }; result: Question[] };
  "ai.deleteQuestion": { args: { id: string; withReplies?: boolean }; result: null };
  /** `unread` is the number of messages after the last one that the user saw on any device. */
  "ai.daily": { args: None; result: { on: boolean; unread: number } };
  /** Starts the message of a day, on a computer with an AI source. `date` is the local date. `false`: call it again later. */
  "ai.startDaily": { args: { date: string; language: string }; result: boolean };
  "ai.setDaily": { args: { on: boolean }; result: null };
  "ai.seeDaily": { args: { id: string }; result: null };

  /** Looks up one English word in the dictionary of the app, without a network. `null` if it has no such word. */
  "dictionary.lookup": { args: { word: string }; result: DictionaryEntry | null };

  "translation.state": { args: { bookId: string }; result: TranslationState };
  /** The translated paragraphs of a unit, in the order of the book. */
  "translation.unit": { args: { bookId: string; unit: string }; result: TranslatedParagraph[] };
  /** Translates the whole book from a page on, or tries again after an error. A computer with an AI source sends the text of the book to it. */
  "translation.start": { args: { bookId: string; here?: { unit: string; start: number } }; result: null };
  /** The books that are ready since the last start, until `translation.seen` on any device. */
  "translation.finished": { args: Record<string, never>; result: FinishedTranslation[] };
  /** The user knows that the book is ready. */
  "translation.seen": { args: { bookId: string }; result: null };
  /** Keeps the finished paragraphs. */
  "translation.stop": { args: { bookId: string }; result: null };
  /** Stops the work and deletes the translation on all devices. */
  "translation.delete": { args: { bookId: string }; result: null };

  "plugins.list": { args: None; result: Plugin[] };
  /** Reads a plugin file and does not install it. The message of the error `badPlugin` is the name of the wrong field. */
  "plugins.check": { args: { text: string }; result: Plugin };
  "plugins.install": { args: { text: string }; result: Plugin };
  /** Also deletes the results in all books. */
  "plugins.remove": { args: { id: string }; result: null };
  "plugins.book": { args: { bookId: string }; result: BookPlugins };
  /** The results of the plugins that are on in this book, in no order. */
  "plugins.items": { args: { bookId: string }; result: PluginItem[] };
  /** Shows a plugin in a book, or hides it and stops its work. It sends nothing. The ID of the translation is `paige.translation`. */
  "plugins.turn": { args: { bookId: string; pluginId: string; on: boolean }; result: null };
  /** From now on, a computer with an AI source sends the text of the book to it. */
  "plugins.start": { args: { bookId: string; pluginId: string; here?: { unit: string; start: number } }; result: null };
  /** Keeps the results. */
  "plugins.stop": { args: { bookId: string; pluginId: string }; result: null };
  /** Stops the work and deletes the results on all devices. */
  "plugins.clear": { args: { bookId: string; pluginId: string }; result: null };

  "learn.pack": { args: { bookId: string }; result: Pack | null };
  "learn.exercises": { args: { bookId: string; chapterId?: string }; result: Exercise[] };
  /** The exercises that wait now, for one book or for all books. */
  "learn.due": { args: { bookId?: string; limit?: number }; result: Exercise[] };
  /** The exercises whose last answer was wrong, the latest mistake first. */
  "learn.weak": { args: { bookId?: string }; result: Exercise[] };
  "learn.answer": { args: { exerciseId: string; correct: boolean }; result: { nextAt: number } };
  /** Call this at the end of each unit. `chapterId` is the ID of a pack chapter or a unit. The core ignores the middle of a chapter. */
  "learn.readChapter": { args: { bookId: string; chapterId: string }; result: null };
  "learn.overview": { args: None; result: BookLearning[] };
  /** What a new user reads first. `null` if the user already reads something. */
  "learn.start": { args: { language: string }; result: { bookId: string; place?: Place } | null };

  "devices.state": { args: None; result: AppState };
  /** This device is the first one. */
  "devices.list": { args: None; result: Device[] };
  /** A code of 8 digits for another device. It is the same code until it ends. */
  "devices.showCode": { args: None; result: { code: string; endsAt: number } };
  /** Waits until another device used the code. Fails with `codeEnded` after 5 minutes or after `hideCode`. */
  "devices.waitForDevice": { args: None; result: { name: string } };
  "devices.hideCode": { args: None; result: null };
  /** Connects to the device that shows this code. */
  "devices.join": { args: { code: string }; result: { name: string } };
  /** With the ID of this device, this device leaves the others. */
  "devices.remove": { args: { deviceId: string }; result: null };
  /** The relay of Syncthing where this computer waits when the usual ways fail. */
  "devices.relay": { args: None; result: RelayState };
  /** `null` turns it off. Fails with `badRelay`, on a phone with `notComputer`, and without other devices with `noDevices`. */
  "devices.setRelay": { args: { address: string | null }; result: RelayState };

  "sync.state": { args: None; result: SyncState };
  "sync.now": { args: None; result: SyncState };
  "sync.progress": { args: None; result: BookProgress };
  /** What the user sees of the app. A phone closes its network while it is hidden, and electronic paper most of the time. */
  "sync.screen": { args: { screen: "normal" | "eink" | "hidden" }; result: null };

  /** The log of this device, without user content. `agent` is the name of the browser engine. `about` comes before the lines in a shared file. */
  "log.read": { args: { agent: string }; result: { about: string; lines: string } };
  /** Writes one line for the interface. `at` has places in its code. */
  "log.report": { args: { error: boolean; text: string; at: string[] }; result: null };

  /** The commands `shell.*` exist only in the app on a computer. Everywhere else the error is `unknownCommand`. */
  "shell.state": { args: None; result: ShellState };
  "shell.setKeepRunning": { args: { on: boolean }; result: ShellState };
  "shell.setStartAtLogin": { args: { on: boolean }; result: ShellState };
  "shell.quit": { args: None; result: ShellState };
  /** Saves a file in the downloads directory and shows it in the file manager. */
  "shell.saveLog": { args: { name: string; text: string }; result: null };
  "shell.update": { args: None; result: UpdateState };
  /** Installs the new version and starts the app again. Fails with `noUpdate` if there is none. */
  "shell.installUpdate": { args: None; result: UpdateState };
}

export interface RelayState {
  address?: string;
  status: "off" | "connecting" | "ready" | "failed";
}

export interface Events {
  "records.changed": { kinds: string[]; remote: boolean };
  "sources.progress": { downloadUrl: string; received: number; total?: number };
  /** `text` is the whole answer so far. `lookingUp`: the app looks for more text in the books. */
  "ai.answer": { id: string; text: string; status: Question["status"]; errorCode?: string; lookingUp?: boolean };
  /** The AI source of this computer changed, here or from another device. */
  "ai.selected": null;
  "app.changed": AppState;
  /** The list of `devices.list` changed. */
  "devices.changed": null;
  "sync.changed": SyncState;
  /** During a download, this comes every 2 seconds. */
  "sync.progress": BookProgress;
  "update.changed": UpdateState;
}
