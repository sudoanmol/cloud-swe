/** Whether there are keys to press, and not only ones that slide in over the page. */
export const hasKeyboard = () => matchMedia('(pointer: fine)').matches;
