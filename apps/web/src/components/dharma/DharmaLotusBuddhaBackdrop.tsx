import { memo } from 'react';

export interface DharmaLotusBuddhaBackdropProps {
  /** Slightly lifts line presence on empty new-session welcome hero; recedes gently during dense conversation threads */
  emphasized?: boolean;
}

const HALO_PETAL_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;
const SUMERU_BEAD_XS = [236, 248, 260, 272, 284, 296, 308, 320, 332, 344, 356, 368, 380, 392, 404] as const;

/**
 * Tang/Song Dunhuang fine-line Baimiao (盛唐白描泥金) seated Buddha on a three-tier Sumeru lotus pedestal.
 * Strictly non-interactive ambient artwork scoped to Default Classic Light Mode (`梵境禅光`).
 */
export const DharmaLotusBuddhaBackdrop = memo(function DharmaLotusBuddhaBackdrop({
  emphasized = false,
}: DharmaLotusBuddhaBackdropProps) {
  return (
    <div
      className={`dharma-buddha-backdrop ${emphasized ? 'is-emphasized' : ''}`}
      aria-hidden="true"
      data-testid="dharma-buddha-backdrop"
    >
      <svg
        className="dharma-buddha-svg"
        viewBox="0 0 640 640"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
      >
        <defs>
          <radialGradient id="dharma-aura-glow" cx="50%" cy="44%" r="48%">
            <stop offset="0%" stopColor="#d7ad5c" stopOpacity="0.22" />
            <stop offset="48%" stopColor="#c59442" stopOpacity="0.09" />
            <stop offset="100%" stopColor="#c59442" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="dharma-head-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#e4be72" stopOpacity="0.24" />
            <stop offset="68%" stopColor="#c59442" stopOpacity="0.06" />
            <stop offset="100%" stopColor="#c59442" stopOpacity="0" />
          </radialGradient>
          <linearGradient id="dharma-gold-wash" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#c99b49" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#8d6223" stopOpacity="0.03" />
          </linearGradient>
          <linearGradient id="dharma-lotus-wash" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#c99b49" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#a06f27" stopOpacity="0.04" />
          </linearGradient>
        </defs>

        {/* Layer 1: Warm Sacred Aureole & Twelve-Petal Mandala (头光与举身光) */}
        <g className="dharma-layer-aureole">
          <circle cx="320" cy="288" r="264" fill="url(#dharma-aura-glow)" />
          <circle cx="320" cy="182" r="96" fill="url(#dharma-head-glow)" />

          {/* Outer Body Aureole (举身光双圈 + 连珠暗纹) */}
          <circle cx="320" cy="292" r="226" stroke="#8f6728" strokeWidth="0.95" strokeOpacity="0.58" />
          <circle cx="320" cy="292" r="217" stroke="#8f6728" strokeWidth="0.7" strokeOpacity="0.42" />
          <circle
            cx="320"
            cy="292"
            r="209"
            stroke="#9a6f2b"
            strokeWidth="1.25"
            strokeOpacity="0.44"
            strokeDasharray="1.4 7.8"
            strokeLinecap="round"
          />

          {/* Head Aureole (头光 + 十二瓣莲华曼荼罗) */}
          <circle cx="320" cy="182" r="82" stroke="#8f6728" strokeWidth="1.05" strokeOpacity="0.65" />
          <circle cx="320" cy="182" r="73" stroke="#8f6728" strokeWidth="0.7" strokeOpacity="0.48" />
          <circle
            cx="320"
            cy="182"
            r="65"
            stroke="#9a6f2b"
            strokeWidth="0.85"
            strokeOpacity="0.42"
            strokeDasharray="1.2 5.4"
            strokeLinecap="round"
          />
          {HALO_PETAL_ANGLES.map((deg) => (
            <g key={deg} transform={`rotate(${deg} 320 182)`}>
              <path
                d="M 320 109 C 326 118, 326 128, 320 134 C 314 128, 314 118, 320 109 Z"
                stroke="#926928"
                strokeWidth="0.75"
                strokeOpacity="0.46"
                fill="url(#dharma-gold-wash)"
              />
              <line
                x1="320"
                y1="100"
                x2="320"
                y2="84"
                stroke="#926928"
                strokeWidth="0.65"
                strokeOpacity="0.34"
                strokeLinecap="round"
              />
            </g>
          ))}
        </g>

        {/* Layer 2: Seated Meditating Buddha in Dhyana Mudra (结跏趺坐禅定印佛陀) */}
        <g
          className="dharma-layer-buddha"
          stroke="#79541e"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {/* Soft mineral-gold volume tint beneath robe */}
          <path
            d="M 297 238 C 266 244, 240 264, 232 296 C 225 322, 224 344, 212 362 C 194 374, 184 388, 192 400 C 202 414, 238 418, 286 416 C 308 420, 332 420, 354 416 C 402 418, 438 414, 448 400 C 456 388, 446 374, 428 362 C 416 344, 415 322, 408 296 C 400 264, 374 244, 343 238 C 335 244, 305 244, 297 238 Z"
            fill="url(#dharma-gold-wash)"
            stroke="none"
          />

          {/* Ushnisha (肉髻) & Crown Pearl (肉髻珠) */}
          <path d="M 301 134 C 301 116, 339 116, 339 134" strokeWidth="1.25" fill="url(#dharma-gold-wash)" />
          <circle cx="320" cy="117" r="3" strokeWidth="0.95" fill="#c79948" fillOpacity="0.22" />
          {/* Cranial dome & snail-curl hairline */}
          <path
            d="M 284 170 C 282 140, 295 129, 320 129 C 345 129, 358 140, 356 170"
            strokeWidth="1.3"
          />
          <path
            d="M 289 159 C 296 149, 308 146, 320 146 C 332 146, 344 149, 351 159"
            strokeWidth="0.95"
            strokeOpacity="0.72"
          />
          {/* Subtle spiral hair texture arcs */}
          <path d="M 298 141 C 305 137, 313 136, 320 136 C 327 136, 335 137, 342 141" strokeWidth="0.7" strokeOpacity="0.5" />

          {/* Serene Face Contour & Elongated Auspicious Earlobes (福耳) */}
          <path
            d="M 289 162 C 288 195, 300 217, 320 219 C 340 217, 352 195, 351 162"
            strokeWidth="1.35"
          />
          <path
            d="M 289 167 C 280 165, 276 174, 277 187 C 278 199, 281 209, 285 213 C 288 215, 291 211, 291 204"
            strokeWidth="1.15"
          />
          <path d="M 284 177 C 282 184, 282 195, 285 203" strokeWidth="0.7" strokeOpacity="0.6" />
          <path
            d="M 351 167 C 360 165, 364 174, 363 187 C 362 199, 359 209, 355 213 C 352 215, 349 211, 349 204"
            strokeWidth="1.15"
          />
          <path d="M 356 177 C 358 184, 358 195, 355 203" strokeWidth="0.7" strokeOpacity="0.6" />

          {/* Urna (白毫), Compassionate Brows, Half-Lowered Eyes & Tranquil Smile */}
          <circle cx="320" cy="160" r="2.1" fill="#8f6524" fillOpacity="0.75" stroke="none" />
          <path d="M 297 171 C 304 166, 312 166, 317 170" strokeWidth="1.05" />
          <path d="M 343 171 C 336 166, 328 166, 323 170" strokeWidth="1.05" />
          <path d="M 299 178 C 304 182.5, 311 182.5, 315 178" strokeWidth="1.1" />
          <path d="M 341 178 C 336 182.5, 329 182.5, 325 178" strokeWidth="1.1" />
          <path d="M 320 171 L 319 190 C 318.2 193, 321.8 193, 321 190" strokeWidth="0.9" strokeOpacity="0.82" />
          <path d="M 315 192.5 C 318 194.5, 322 194.5, 325 192.5" strokeWidth="0.8" strokeOpacity="0.72" />
          <path d="M 311 201.5 C 316 205, 324 205, 329 201.5" strokeWidth="1.05" />
          <path d="M 315 205.5 C 318 207.2, 322 207.2, 325 205.5" strokeWidth="0.75" strokeOpacity="0.65" />

          {/* Neck & Three Auspicious Neck Folds (三道纹) */}
          <path d="M 305 216 C 304 226, 302 233, 297 238" strokeWidth="1.2" />
          <path d="M 335 216 C 336 226, 338 233, 343 238" strokeWidth="1.2" />
          <path d="M 306 226 C 314 230, 326 230, 334 226" strokeWidth="0.8" strokeOpacity="0.65" />
          <path d="M 303 233 C 314 237.5, 326 237.5, 337 233" strokeWidth="0.8" strokeOpacity="0.6" />

          {/* Outer Robe & Crossed Lotus Legs Silhouette */}
          <path
            d="M 297 238 C 266 244, 240 264, 232 296 C 225 322, 224 344, 212 362 C 194 374, 184 388, 192 400 C 202 414, 238 418, 286 416 C 308 420, 332 420, 354 416 C 402 418, 438 414, 448 400 C 456 388, 446 374, 428 362 C 416 344, 415 322, 408 296 C 400 264, 374 244, 343 238"
            strokeWidth="1.45"
          />

          {/* Flowing Tang/Song Sanghati Drapery Folds (通肩袈裟流云衣褶) */}
          <path d="M 294 240 C 304 265, 336 265, 346 240" strokeWidth="1.15" />
          <path d="M 278 247 C 296 286, 344 286, 362 247" strokeWidth="1.05" strokeOpacity="0.82" />
          <path d="M 264 264 C 290 310, 350 310, 376 264" strokeWidth="0.95" strokeOpacity="0.72" />
          <path d="M 276 246 C 302 284, 336 314, 374 344" strokeWidth="1.05" strokeOpacity="0.78" />
          <path d="M 254 292 C 250 326, 258 348, 286 355" strokeWidth="1.2" />
          <path d="M 386 292 C 390 326, 382 348, 354 355" strokeWidth="1.2" />
          <path d="M 236 314 C 244 334, 256 349, 274 358" strokeWidth="0.85" strokeOpacity="0.65" />
          <path d="M 404 314 C 396 334, 384 349, 366 358" strokeWidth="0.85" strokeOpacity="0.65" />

          {/* Lower Lap & Crossed-Knee Robe Cascades (衣裾覆莲) */}
          <path d="M 214 366 C 236 360, 266 364, 294 374" strokeWidth="1.05" strokeOpacity="0.8" />
          <path d="M 426 366 C 404 360, 374 364, 346 374" strokeWidth="1.05" strokeOpacity="0.8" />
          <path d="M 200 392 C 232 384, 264 388, 292 398" strokeWidth="0.9" strokeOpacity="0.68" />
          <path d="M 440 392 C 408 384, 376 388, 348 398" strokeWidth="0.9" strokeOpacity="0.68" />
          <path d="M 248 386 C 264 376, 284 376, 298 384" strokeWidth="1.05" strokeOpacity="0.76" />
          <path d="M 392 386 C 376 376, 356 376, 342 384" strokeWidth="1.05" strokeOpacity="0.76" />
          <path d="M 282 404 C 304 411, 336 411, 358 404" strokeWidth="0.95" strokeOpacity="0.72" />

          {/* Dhyana Mudra Hands (法界禅定印) & Luminous Mani Pearl (摩尼宝珠) */}
          <path d="M 286 355 C 296 367, 344 367, 354 355" strokeWidth="1.25" />
          <path d="M 294 351 C 304 345, 314 345, 320 348 C 326 345, 336 345, 346 351" strokeWidth="1.15" />
          <path d="M 301 356 C 312 360, 328 360, 339 356" strokeWidth="0.85" strokeOpacity="0.72" />
          <circle cx="320" cy="336" r="5.2" strokeWidth="1.05" fill="#d6ad5e" fillOpacity="0.22" />
          <circle cx="320" cy="336" r="10.5" strokeWidth="0.65" strokeOpacity="0.45" />
          <circle cx="320" cy="336" r="16" strokeWidth="0.55" strokeOpacity="0.28" strokeDasharray="1.2 4" />
        </g>

        {/* Layer 3: Three-Tier Carved Sumeru Lotus Throne (三层仰覆莲须弥座) */}
        <g
          className="dharma-layer-lotus"
          stroke="#7e5820"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {/* Lotus Seed-Pod Rim (莲台承面) */}
          <path d="M 176 413 C 232 425, 408 425, 464 413" strokeWidth="1.1" strokeOpacity="0.78" />

          {/* Back-Row Upturned Interstitial Petals */}
          <path d="M 190 422 C 194 406, 206 404, 214 420" strokeWidth="0.95" strokeOpacity="0.62" />
          <path d="M 234 424 C 240 407, 254 407, 260 424" strokeWidth="0.95" strokeOpacity="0.68" />
          <path d="M 284 426 C 290 409, 304 409, 310 426" strokeWidth="0.95" strokeOpacity="0.72" />
          <path d="M 330 426 C 336 409, 350 409, 356 426" strokeWidth="0.95" strokeOpacity="0.72" />
          <path d="M 380 424 C 386 407, 400 407, 406 424" strokeWidth="0.95" strokeOpacity="0.68" />
          <path d="M 426 420 C 434 404, 446 406, 450 422" strokeWidth="0.95" strokeOpacity="0.62" />

          {/* Front-Row Sculpted Upturned Lotus Petals (仰莲七瓣) */}
          {/* Center Grand Petal */}
          <path
            d="M 320 412 C 336 420, 344 438, 336 456 C 328 459, 312 459, 304 456 C 296 438, 304 420, 320 412 Z"
            strokeWidth="1.35"
            fill="url(#dharma-lotus-wash)"
          />
          <path d="M 320 418 L 320 453" strokeWidth="0.75" strokeOpacity="0.56" />

          {/* Inner Left & Right Petals */}
          <path
            d="M 272 414 C 288 421, 298 438, 294 456 C 280 458, 264 456, 254 452 C 248 436, 256 420, 272 414 Z"
            strokeWidth="1.25"
            fill="url(#dharma-lotus-wash)"
          />
          <path d="M 273 420 C 274 432, 275 444, 276 453" strokeWidth="0.7" strokeOpacity="0.52" />

          <path
            d="M 368 414 C 352 421, 342 438, 346 456 C 360 458, 376 456, 386 452 C 392 436, 384 420, 368 414 Z"
            strokeWidth="1.25"
            fill="url(#dharma-lotus-wash)"
          />
          <path d="M 367 420 C 366 432, 365 444, 364 453" strokeWidth="0.7" strokeOpacity="0.52" />

          {/* Outer Left & Right Petals */}
          <path
            d="M 224 416 C 240 423, 252 438, 250 453 C 234 455, 218 452, 208 446 C 202 433, 210 420, 224 416 Z"
            strokeWidth="1.15"
            fill="url(#dharma-lotus-wash)"
          />
          <path d="M 226 422 C 228 433, 230 443, 232 450" strokeWidth="0.65" strokeOpacity="0.48" />

          <path
            d="M 416 416 C 400 423, 388 438, 390 453 C 406 455, 422 452, 432 446 C 438 433, 430 420, 416 416 Z"
            strokeWidth="1.15"
            fill="url(#dharma-lotus-wash)"
          />
          <path d="M 414 422 C 412 433, 410 443, 408 450" strokeWidth="0.65" strokeOpacity="0.48" />

          {/* Wing Petals */}
          <path
            d="M 182 418 C 198 424, 208 436, 208 448 C 192 449, 178 444, 170 436 C 168 426, 174 420, 182 418 Z"
            strokeWidth="1.05"
            fill="url(#dharma-lotus-wash)"
          />
          <path
            d="M 458 418 C 442 424, 432 436, 432 448 C 448 449, 462 444, 470 436 C 472 426, 466 420, 458 418 Z"
            strokeWidth="1.05"
            fill="url(#dharma-lotus-wash)"
          />

          {/* Central Sumeru Waist & Pearl-Bead Frieze (须弥束腰与连珠纹) */}
          <path d="M 206 458 L 434 458" strokeWidth="1.25" />
          <path
            d="M 218 458 C 225 467, 225 475, 214 483 L 426 483 C 415 475, 415 467, 422 458"
            strokeWidth="1.15"
            fill="url(#dharma-gold-wash)"
          />
          <path d="M 222 464 L 418 464" strokeWidth="0.65" strokeOpacity="0.52" />
          <path d="M 220 477 L 420 477" strokeWidth="0.65" strokeOpacity="0.52" />
          {SUMERU_BEAD_XS.map((cx) => (
            <circle key={cx} cx={cx} cy="470.5" r="2" strokeWidth="0.8" fill="#c79948" fillOpacity="0.18" />
          ))}

          {/* Lower Inverted Lotus Petals (覆莲座) */}
          <path
            d="M 304 483 C 298 498, 304 514, 320 520 C 336 514, 342 498, 336 483 Z"
            strokeWidth="1.2"
            fill="url(#dharma-lotus-wash)"
          />
          <path
            d="M 260 483 C 254 498, 260 512, 276 518 C 290 512, 298 498, 296 483 Z"
            strokeWidth="1.15"
            fill="url(#dharma-lotus-wash)"
          />
          <path
            d="M 380 483 C 386 498, 380 512, 364 518 C 350 512, 342 498, 344 483 Z"
            strokeWidth="1.15"
            fill="url(#dharma-lotus-wash)"
          />
          <path
            d="M 216 483 C 208 496, 214 509, 232 515 C 246 510, 254 498, 254 483 Z"
            strokeWidth="1.05"
            fill="url(#dharma-lotus-wash)"
          />
          <path
            d="M 424 483 C 432 496, 426 509, 408 515 C 394 510, 386 498, 386 483 Z"
            strokeWidth="1.05"
            fill="url(#dharma-lotus-wash)"
          />

          {/* Auspicious Cloud-Scroll Base & Quiet Horizon (祥云瑞草托底) */}
          <path
            d="M 184 522 C 232 528, 408 528, 456 522"
            strokeWidth="1.05"
            strokeOpacity="0.65"
          />
          <path
            d="M 224 526 C 194 528, 174 522, 160 514 C 148 508, 134 512, 136 522 C 138 530, 152 532, 162 526"
            strokeWidth="0.95"
            strokeOpacity="0.54"
          />
          <path
            d="M 416 526 C 446 528, 466 522, 480 514 C 492 508, 506 512, 504 522 C 502 530, 488 532, 478 526"
            strokeWidth="0.95"
            strokeOpacity="0.54"
          />
          <path
            d="M 150 537 C 214 542, 426 542, 490 537"
            strokeWidth="0.7"
            strokeOpacity="0.38"
          />
        </g>
      </svg>
    </div>
  );
});
