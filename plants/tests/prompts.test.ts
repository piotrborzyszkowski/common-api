/**
 * Tests for the role a free-text input is given inside the prompt.
 *
 * On suggest, the note and the voice transcript are the same question — what the
 * user wants growing in the spot — and the spot itself arrives separately, as
 * `areaDescription` plus the structured conditions/placement of an area the user
 * already defined. Labelling the two inputs differently, or letting spot text be
 * read as a wish, changes the recommendations, so the labels are pinned here.
 */
import { buildIdentifyUserMessage, buildSuggestUserMessage } from '../src/llm/prompts';

describe('buildSuggestUserMessage — free text is wishes, not place', () => {
  it('labels a typed note and a voice transcript identically as wishes', () => {
    const msg = buildSuggestUserMessage({
      locale: 'en',
      textNote: 'something colourful',
      voiceTranscript: 'the dog must not poison itself',
    });

    expect(msg).toContain('User wishes: something colourful');
    expect(msg).toContain('User wishes (spoken): the dog must not poison itself');
    // The old unlabelled framing gave spoken input no role at all.
    expect(msg).not.toContain('Voice transcript:');
  });

  it('carries the spot separately from the wishes', () => {
    const msg = buildSuggestUserMessage({
      locale: 'en',
      areaDescription: 'front border, near the shed',
      textNote: 'something colourful',
    });

    expect(msg).toContain('Target location: front border, near the shed');
    expect(msg).toContain('User wishes: something colourful');
  });

  it('assumes a typical home when no area was described', () => {
    expect(buildSuggestUserMessage({ locale: 'en' })).toContain(
      'Target location: unspecified — assume a typical home',
    );
  });
});

describe('buildIdentifyUserMessage — no wishes framing', () => {
  it('keeps note and transcript unlabelled: identify has nothing to want', () => {
    const msg = buildIdentifyUserMessage({
      locale: 'en',
      textNote: 'aromatic grey-leaved shrub',
      voiceTranscript: 'purple flower spikes',
    });

    expect(msg).toContain('User note: aromatic grey-leaved shrub');
    expect(msg).toContain('Voice transcript: purple flower spikes');
    expect(msg).not.toContain('wishes');
  });
});
