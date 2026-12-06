import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { ServerAdSignature } from '../types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface BuiltInBookendCueEntry extends ServerAdSignature {
  audioFileName: string;
  description: string;
}

/**
 * Pre-isolated, verified acoustic Bookend Audio Cues for Stage 1 (Phase 1A) detection.
 * These run at the very front of Stage 1 before Stage 1B full-ad scanning and Stage 2 AI,
 * bracketing entire multi-spot mid-roll breaks for 0 AI tokens.
 */
export const BUILT_IN_BOOKEND_CUES: BuiltInBookendCueEntry[] = [
  {
    signatureId: 'sig-fp2-3-2f7a94e583a28e80',
    ownerId: 'system-builtin',
    showName: 'Dungeons and Daddies',
    label: '[BOOKEND_BOTH] Dungeons & Daddies Midroll Chime Sting',
    category: 'mid-roll-ad',
    durationSec: 1.3,
    fingerprintHash: 'fp2-3-2f7a94e583a28e80',
    headFingerprint:
      'v2:46789aaaaaaaaaa999aaaaaa999887654444320058899aaaaaaaaaaaa9999999999887665433210000234566666667788999aabbbaa98789aaaaa9980123345566678899aabbbbcbbbaa988888887655',
    tailFingerprint:
      'v2:46789aaaaaaaaaa999aaaaaa999887654444320058899aaaaaaaaaaaa9999999999887665433210000234566666667788999aabbbaa98789aaaaa9980123345566678899aabbbbcbbbaa988888887655',
    fullFingerprint:
      'v2:3456778889999aaaaaaaaaaaaaaaaaaaaaaaa999999aaaaaaaaaaaaaaa999999988887776655444444444433221100004568888999999aaaaaaaaaaaaaaaaaaaaaaaaaaa9999999999999999999999998888877776666555444332222111000000001122344455566666666666666666777788889999999aaaaaabbbbbbbaaaaa998877888999aaaaaaaaaaaa999998800112222333444455556666666677788899999aaaaaabbbbbbbbbbccbbbbbbbaaa999888888888888888877766655555',
    hitCount: 0,
    sourceType: 'manual-ui',
    audioFileName: 'builtin_daddies_midroll_chime.wav',
    description:
      'Shared 2-note mid-roll transition chime played before and after sponsor spots.',
  },
  {
    signatureId: 'sig-fp2-5-accca57a22684ba6',
    ownerId: 'system-builtin',
    showName: 'Dungeons and Daddies',
    label: '[BOOKEND_ENTRY] Dungeons & Daddies Midroll Entry Guitar Slide',
    category: 'mid-roll-ad',
    durationSec: 2.4,
    fingerprintHash: 'fp2-5-accca57a22684ba6',
    headFingerprint:
      'v2:0224544368bbbaaaaa9868bbbba8764599aa97661455553147999bca859a557899998868ddcc95574545675159aa8bca85bb2388767898668ceda6561335653059bb9bcb86ab5599abbaa98897687566',
    tailFingerprint:
      'v2:0224544368bbbaaaaa9868bbbba8764599aa97661455553147999bca859a557899998868ddcc95574545675159aa8bca85bb2388767898668ceda6561335653059bb9bcb86ab5599abbaa98897687566',
    fullFingerprint:
      'v2:002222234555544433356789abcbbbbaaaaaaaaaaaa9998876689abbbabbbbba99887765434578999aaaaaa988766557023445555445554332235678899999aabccbba987668abb96435678889999999999988876668acddddccccb976555668156554445556676532245789abba988abcccba987679bdc95103578888877667788899976556789acdeeddcb9765545802333334566655432113589abccba99abddcba987779bcc97435689999aabbbbaaaaaa99887888887667788766566667',
    hitCount: 0,
    sourceType: 'manual-ui',
    audioFileName: 'builtin_daddies_entry_slide_1.wav',
    description:
      'Acoustic guitar entry slide signaling the start of a mid-roll sponsor break.',
  },
  {
    signatureId: 'sig-fp2-5-edb50c23b9f6735f',
    ownerId: 'system-builtin',
    showName: 'Dungeons and Daddies',
    label:
      '[BOOKEND_ENTRY] Dungeons & Daddies Midroll Entry Guitar Slide (Alt)',
    category: 'mid-roll-ad',
    durationSec: 2.4,
    fingerprintHash: 'fp2-5-edb50c23b9f6735f',
    headFingerprint:
      'v2:79941258ab987997788999a76777640189accbba577101475569b98aaaaabba759aa97556679bb97457313573136a9abb9aba98889abca767448bc8745743357658aba9741359aaabbbbbb988428aa99',
    tailFingerprint:
      'v2:79941258ab987997788999a76777640189accbba577101475569b98aaaaabba759aa97556679bb97457313573136a9abb9aba98889abca767448bc8745743357658aba9741359aaabbbbbb988428aa99',
    fullFingerprint:
      'v2:58999986421122356789abbaa99888889aa98767788888999999aa9876667777776666520001478899aabcdccbbbbba95677776310000234577655556779abba98899aaaaaaaaaaabbbbbba8655689aaaaa998876555666666789aabbbba9778445567653212234567753212234679a9999abccbaa9aabbbaaa99988888899aabbbbccb986666665434579abbcba8778444567754333334556766556789aabbbaa987654322234578aaaaaaaabbbbbbbbbbbbbba99888875322469aaaaaa999a',
    hitCount: 0,
    sourceType: 'manual-ui',
    audioFileName: 'builtin_daddies_entry_slide_2.wav',
    description:
      'Alternate acoustic guitar intro cue heard before late-episode mid-roll breaks.',
  },
  {
    signatureId: 'sig-fp2-4-56ad9562a330d7ae',
    ownerId: 'system-builtin',
    showName: 'Dungeons and Daddies',
    label: '[BOOKEND_EXIT] Dungeons & Daddies Midroll Exit Guitar Riff',
    category: 'mid-roll-ad',
    durationSec: 2.2,
    fingerprintHash: 'fp2-4-56ad9562a330d7ae',
    headFingerprint:
      'v2:999876adba8646a9988bca9789aa988631048421b87665bfeca625ba889aa9767877788755654431c97778dfeca605da667876677876667888764443b6679c9789a715db9abccc956864568887654322',
    tailFingerprint:
      'v2:999876adba8646a9988bca9789aa988631048421b87665bfeca625ba889aa9767877788755654431c97778dfeca605da667876677876667888764443b6679c9789a715db9abccc956864568887654322',
    fullFingerprint:
      'v2:999999988776668abdccbba988765445689a9999887789acccbba99878899aaaaa999998887654321001357875321111cb9877766665569bdfffedcba986421358abaa98888899abba9988776678888877778888887765555666554444443210dca98877777778adffffedccba96420259ccb97666667778877666667777887766666666778888888777655444444443ca975667789abba98778999aaa97520369cdca999abbbcccccccca875567887654455566789888877766554433222222',
    hitCount: 0,
    sourceType: 'manual-ui',
    audioFileName: 'builtin_daddies_exit_riff_1.wav',
    description:
      'Acoustic guitar outro sting closing the main mid-roll ad block.',
  },
  {
    signatureId: 'sig-fp2-4-cbf280ea141af345',
    ownerId: 'system-builtin',
    showName: 'Dungeons and Daddies',
    label: '[BOOKEND_EXIT] Dungeons & Daddies Midroll Exit Guitar Riff (Alt)',
    category: 'mid-roll-ad',
    durationSec: 2.05,
    fingerprintHash: 'fp2-4-cbf280ea141af345',
    headFingerprint:
      'v2:78889abbabbbba9bcb9764356204888766655565789accca9acddb999755544674146895355557767aaaccba78bccbaaa8766436840126965786578768abccca99acea57a8654326853348a767643788',
    tailFingerprint:
      'v2:78889abbabbbba9bcb9764356204888766655565789accca9acddb999755544674146895355557767aaaccba78bccbaaa8766436840126965786578768abccca99acea57a8654326853348a767643788',
    fullFingerprint:
      'v2:67988877899aabbbcbbbaabbbbbbbbbaaaaaabbccba9988766544334567531000357888898876666666555455566665567888999abcddcccbbaa99abbccddddcbaa9999998765555554444556776532123566789a8754234555555456778776668aaaaaaabccccccba987789abbcccccbbaaaaaa9887766665543334678753100111246798765567788776556778877756789abbcccddcccbba9999aaabccdeca865689aa9876655443332346798654333334679a98766667765432356798888',
    hitCount: 0,
    sourceType: 'manual-ui',
    audioFileName: 'builtin_daddies_exit_riff_2.wav',
    description:
      'Alternate closing guitar riff separating sponsor blocks before returning to gameplay.',
  },
];

export function resolveBuiltInCueEntry(
  signatureId?: string,
  label?: string,
  fingerprintHash?: string
): BuiltInBookendCueEntry | null {
  const cleanId = (signatureId || '').trim();
  const cleanHash = (fingerprintHash || '').trim();
  const cleanLabel = (label || '').trim().toLowerCase();

  for (const cue of BUILT_IN_BOOKEND_CUES) {
    if (cleanId && cue.signatureId === cleanId) return cue;
    if (cleanHash && cue.fingerprintHash === cleanHash) return cue;
    if (cleanLabel && cue.label.toLowerCase() === cleanLabel) return cue;
  }
  return null;
}

export function resolveBuiltInCueWavPath(
  signatureId?: string,
  label?: string,
  fingerprintHash?: string
): { cue: BuiltInBookendCueEntry; wavPath: string } | null {
  const cue = resolveBuiltInCueEntry(signatureId, label, fingerprintHash);
  if (!cue) return null;
  const wavPath = path.join(__dirname, cue.audioFileName);
  if (!fs.existsSync(wavPath)) return null;
  return { cue, wavPath };
}
