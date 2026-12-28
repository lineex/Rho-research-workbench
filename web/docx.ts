export const isDocxDocument = (path: string) => /\.docx$/i.test(path);
export const isWordDocument = (path: string) => /\.docx?$/i.test(path);
export const isOfficeDocument = (path: string) => /\.(docx?|docm|dotx|dotm|pptx|pptm|potx|potm|xlsx|xlsm|xltx|xltm)$/i.test(path);
