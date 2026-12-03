/// <reference lib="dom" />

const MODEL = '/model';
const SAVED = '.env now says TENERAL_MODEL=';
const RESTART = ". The agent's body is started again with it within a few seconds";

/** The authenticated command returns the same text as the terminal (keeper/model.ts). */
export function modelEditor(command: (line: string) => Promise<Record<string, unknown>>): () => void {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const dialog = $<HTMLDialogElement>('model-editor');
  const form = $<HTMLFormElement>('model-form');
  const input = $<HTMLInputElement>('model-id');
  const suggestions = $('model-suggestions');
  const choice = $<HTMLSelectElement>('model-choice');
  const review = $('model-review'), target = $('model-target'), current = $('model-current');
  const status = $('model-status'), error = $('model-error');
  const confirm = $<HTMLButtonElement>('model-confirm'), back = $<HTMLButtonElement>('model-back');
  const close = $<HTMLButtonElement>('model-close');
  let loading = 0;
  let saving = false;
  let configured = '';
  let provider = '';
  let pending = '';

  async function ask(line: string): Promise<string[]> {
    const reply = await command(line);
    if (Array.isArray(reply.lines) && reply.lines.length > 0 && reply.lines.every((line) => typeof line === 'string')) return reply.lines;
    throw new Error(typeof reply.why === 'string' ? reply.why : 'No command reply arrived.');
  }

  async function readModel(request: number): Promise<void> {
    try {
      const [model, providerLine, ...details] = await ask(MODEL);
      if (!dialog.open || request !== loading) return;
      status.textContent = '';
      if (!model?.startsWith('Model: ') || !providerLine?.startsWith('Provider: ')) {
        error.textContent = model ?? 'The current model could not be read.';
        return;
      }

      configured = model.slice('Model: '.length);
      provider = providerLine;
      current.textContent = `Current model: ${configured} · ${provider}`;
      const usual = details.find((line) => line.startsWith('Usual ones here: '));
      const offered = usual?.slice('Usual ones here: '.length).split('. /model list asks the provider')[0]?.split(', ') ?? [];
      choice.replaceChildren(new Option('Choose a suggestion', ''), ...offered.map((id) => new Option(id, id)));
      suggestions.hidden = offered.length === 0;
      form.hidden = false;
    } catch (err) {
      if (!dialog.open || request !== loading) return;
      status.textContent = '';
      error.textContent = `Could not read the current model. ${err instanceof Error ? err.message : 'Check the connection.'} Reopen the editor to retry.`;
    }
  }

  function clearError(): void {
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
    error.textContent = '';
  }

  choice.addEventListener('change', () => {
    if (choice.value !== '') {
      input.value = choice.value;
      clearError();
    }
  });
  input.addEventListener('input', () => {
    choice.value = input.value;
    if (choice.selectedIndex < 0) choice.value = '';
    clearError();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (form.hidden || saving) return;
    // The command parser joins whitespace and keeper/model.ts accepts optional outer quotes.
    const raw = input.value.trim().replace(/\s+/g, ' ');
    const name = raw.replace(/^(["'])(.*)\1$/, '$2').trim();
    // "list" without quotes is a read command.
    pending = `${MODEL} ${raw === 'list' ? '"list"' : raw}`;
    const problem = name === '' ? 'Enter a model ID.'
      : /[\x00-\x1f\x7f]/.test(raw) || pending.length > 300 ? 'Enter a model ID that fits in this command (up to 293 characters, without control characters).'
      : name === configured && configured !== 'not set' ? 'This model is already configured. Choose another model to change it.'
      : '';
    error.textContent = problem;
    if (problem !== '') {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', 'model-error');
      input.focus();
      return;
    }
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
    target.textContent = `Switch to ${name}?`;
    form.hidden = true;
    review.hidden = false;
    target.focus();
  });

  back.addEventListener('click', () => {
    showForm();
    input.focus();
  });

  function showForm(): void {
    review.hidden = true;
    form.hidden = false;
  }

  confirm.addEventListener('click', async () => {
    if (saving || review.hidden) return;
    saving = true;
    confirm.setAttribute('aria-disabled', 'true');
    back.disabled = close.disabled = true;
    status.textContent = 'Testing the model…';
    try {
      const lines = await ask(pending);
      const last = lines.at(-1) ?? '';
      const end = last.lastIndexOf(RESTART);
      if (last.startsWith(SAVED) && end > SAVED.length) {
        current.textContent = `Current model: ${last.slice(SAVED.length, end)} · ${provider}`;
        review.hidden = true;
        status.textContent = lines.join('\n');
        close.textContent = 'Close';
      } else {
        showForm();
        status.textContent = '';
        error.textContent = lines.join('\n');
        input.focus();
      }
    } catch (err) {
      review.hidden = true;
      status.textContent = '';
      error.textContent = `Could not verify the result. ${err instanceof Error ? err.message : 'Check the connection.'} Reopen the editor to check the current model before trying again.`;
      close.textContent = 'Close';
    } finally {
      saving = false;
      confirm.removeAttribute('aria-disabled');
      back.disabled = close.disabled = false;
      if (form.hidden) close.focus();
    }
  });

  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });

  return () => {
    if (dialog.open) return;
    form.reset();
    clearError();
    form.hidden = review.hidden = true;
    current.textContent = '';
    status.textContent = 'Reading the current model…';
    close.textContent = 'Cancel';
    dialog.showModal();
    void readModel(++loading);
  };
}
