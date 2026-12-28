# The 20 vs 20 blink test

The question: **does Unposed actually give you fewer closed-eye photos than a normal timer?**
Last round's judges rewarded entries that checked their own accuracy, so this is the proof section of the post.

## Setup (5 minutes)

- Same seat, same light, same distance (about an arm's length) for every photo.
- Steady light facing you. No TV flicker behind you.
- Don't try to stop blinking. Blink, talk and smile the way you normally would.
- Let the app run for 30 seconds first so the readings settle.

## Run it (about 8 minutes)

1. In the booth, open **More → Run the 20 vs 20 blink test**.
2. Leave it at 20 photos of each kind and press **Start the test**.
3. The app takes 40 photos in random order. Timer photos count down 3-2-1. Unposed photos watch for 4 seconds. Just sit naturally.
4. When it finishes, you see all 40 photos shuffled together, with no captions, so you can't tell which mode took which. For each one press **O** (both eyes open) or **C** (closed or half-closed). Half-closed counts as closed.
5. On the results screen press **Save results**. Tick **Also save the 40 test photos** if you want to show examples in the post.

## Put it in the post

```bash
npm run summarize -- "<your Pictures folder>/Unposed/blink-test-<date>/results.csv"
```

Paste the table it prints into the "How it responds to human signals" section. Report whatever you get, even if the gap is small. An honest small win reads better than a claim nobody can check.

What to say alongside it:

- One person, one room, one lighting setup, labelled blind by the same person.
- The SDK's own blink gap for each kept frame is in the CSV (`sdk_blink_gap_ms`), so readers can see how often the timer landed within 200 ms of a blink.
- If Unposed picks still land on blinks, the likely cause is a clock offset between the app's frames and the SDK's samples. Adjust `CLOCK_OFFSET_MS` in `src/renderer.js` (try 50 or 100) and run it again.

## Optional: a second person

If a friend or family member agrees, run it once on them too. Ask first, and delete their photos afterwards unless they want them.
