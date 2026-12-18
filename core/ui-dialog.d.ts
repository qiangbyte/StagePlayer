interface Options {title?: string; okText?: string; cancelText?: string; danger?: boolean; placeholder?: string}
export function uiConfirm(message: string, options?: Options): Promise<boolean>;
export function uiPrompt(message: string, value?: string, options?: Options): Promise<string | null>;
