// The parts of data/parameters the Python suite never reaches with a bundled
// profile: Konsumtionskompassen's files (left out of the public release),
// csv quoting, short rows and blank lines, Python's errors from a malformed
// file, and exact halves in the parameter view's numbers. Expected values
// were written by running the Python (next/src/caia/data/parameters.py) on
// Karlstad's profile with these files in its data folder.

import { describe, expect, test } from "bun:test";
import {
	displayNumber,
	getDataContext,
	loadCitizenSurvey,
	loadConsumptionData,
	loadEnergyData,
	parameterView,
} from "../src/data/parameters.ts";
import { type Kommun, load } from "../src/kommun.ts";
import { BUNDLED } from "../src/kommuner/bundled.ts";

type Outcome = { result?: unknown; raises?: string; message?: string };
type Scenario = {
	files: Record<string, string>;
	context: Outcome;
	load_energy_data?: string;
	load_consumption_data?: string;
	load_citizen_survey?: string;
	view?: Record<string, [string, string]>;
};

const SCENARIOS: Record<string, Scenario> = {
	"full": {
		"files": {
			"fotavtryck-per-konsumtionskategori.json": "[{\"label\": \"Bilar\", \"Karlstad\": 1300.5, \"per100sek\": 8.25, \"coicop\": \"07.D\"}, {\"label\": \"flyg\", \"Karlstad\": 712, \"per100sek\": 0, \"coicop\": \"07.3.3\"}, {\"label\": \"\", \"Karlstad\": 1}, {\"label\": \"Mat\", \"Karlstad\": null, \"per100sek\": \"3,1\", \"coicop\": \"01.1.4\"}, {\"label\": \"Boende\", \"Karlstad\": [1, \"två\"], \"per100sek\": {\"a\": true}, \"coicop\": \"04.2.1\"}, {\"label\": \"Värme\", \"Karlstad\": 1e-07, \"per100sek\": 2.5e+16, \"coicop\": \"04.5.5\"}]",
			"hushållens-totala-utsläpp-över-tid.json": "[{\"region\": \"Karlstad\", \"2019\": 5400.5, \"2020\": 5200.4, \"2021\": \"5_100\", \"2022\": 4999.5, \"2018\": 1}, {\"code\": \"SE\", \"2021\": 2.5, \"2022\": 3.5}, {\"foo\": 1}, {\"region\": \"\", \"code\": \"\", \"2023\": 7}]",
			"Kommunkoncernens_egna_konsumtionsbaserade_CO2e-utsläpp.json": "{\"data\": [{\"Huvudkategori\": \"Bygg\", \"Kategori\": \"Hus\", \"Kg CO2e\": 123456.7}, {\"Huvudkategori\": \"\", \"Kategori\": \"Mat\", \"Kg CO2e\": true}, {\"Kategori\": \"Resor\", \"Kg CO2e\": \"9\"}, {\"Huvudkategori\": \"Bygg\", \"Kategori\": \"Vägar\", \"Kg CO2e\": 2500.5}, 5, {\"Huvudkategori\": \"Bygg\", \"Kategori\": \"Broar\", \"Kg CO2e\": 0.1}, {\"Huvudkategori\": \"Bygg\", \"Kategori\": \"Tunnlar\", \"Kg CO2e\": 2500.5}]}",
			"energianvandning_bostader_karlstad.csv": "Kategori,MWh\n\"Småhus, stora\",318462\n\nFlerbostadshus\n\"Per \"\"person\"\"\",6.67\nTotalt,\"1 000\",extra\n",
			"medborgarundersokning_karlstad_2024.csv": "Question,Response_Option,Percentage\nMeat_Frequency,Ofta,52.0\nMeat_Frequency\n,Aldrig,3\n\"Bil\nfråga\",Ja,40\n"
		},
		"context": {
			"result": 6117
		},
		"load_energy_data": "## Energianvandning bostader Karlstad (MWh)\n- Småhus, stora: 318462 MWh\n- Per \"person\": 6.67 MWh\n- Totalt: 1 000 MWh\n",
		"load_consumption_data": "## Konsumtionsbaserade utslapp Karlstad\n\n### Fotavtryck per konsumtionskategori (kg CO2e/person/ar):\n- Bilar: 1300.5 kg CO2e/pers/ar (8.25 kg CO2e/100 SEK)\n- flyg: 712 kg CO2e/pers/ar\n- Mat: None kg CO2e/pers/ar (3,1 kg CO2e/100 SEK)\n- Boende: [1, 'två'] kg CO2e/pers/ar ({'a': True} kg CO2e/100 SEK)\n- Värme: 1e-07 kg CO2e/pers/ar (2.5e+16 kg CO2e/100 SEK)\n\n### Hushållens totala utsläpp över tid (kg CO2e/person/år):\n- Karlstad: 2020: 5200, 2021: 5100, 2022: 5000\n- SE: 2021: 2, 2022: 4\n- okänd region: 2023: 7\n\n### Kommunkoncernens egna konsumtionsbaserade utsläpp (ton CO2e, totalt 128)\n\n**Bygg** (totalt 128 ton):\n- Hus: 123 ton\n- Vägar: 3 ton\n- Tunnlar: 3 ton\n- Broar: 0 ton\n\n**Övrigt** (totalt 0 ton):\n- Mat: 0 ton\n",
		"load_citizen_survey": "## Medborgarundersokning Karlstad 2024\n\n### Meat_Frequency:\n- Ofta: 52.0%\n\n### :\n- Aldrig: 3%\n\n### Bil\nfråga:\n- Ja: 40%\n",
		"view": {
			"HEAT_energy_use_percap_res": [
				"Läses ur datafilen vid varje analys",
				"MWh, Per person, gånger 1 000. Datafil: Energianvändning bostäder (Småhus/Flerbostadshus)."
			],
			"HEAT_share_district_heating_res": [
				"Läses ur datafilen vid varje analys",
				"Småhus vs Flerbostadshus. Datafil: Energianvändning bostäder (Småhus/Flerbostadshus)."
			],
			"CONS_dir_vehicle_CO2e_pc_Karlstad": [
				"1 300",
				"Bilar (COICOP 07.D), Karlstad. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_air_travel_CO2e_pc_Karlstad": [
				"712",
				"Flyg (COICOP 07.3.3), Karlstad. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_district_heat_CO2e_pc_Karlstad": [
				"0,000000100",
				"Värme (COICOP 04.5.5), Karlstad. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_dairy_eggs_CO2e_pc_Karlstad": [
				"Läses ur datafilen vid varje analys",
				"Mat (COICOP 01.1.4), Karlstad. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_housing_imputed_rent_CO2e_pc_Karlstad": [
				"Läses ur datafilen vid varje analys",
				"Boende (COICOP 04.2.1), Karlstad. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_dir_vehicle_intensity_CO2e_per100sek": [
				"8,25",
				"Bilar (COICOP 07.D), per100sek. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_air_travel_intensity_CO2e_per100sek": [
				"0",
				"Flyg (COICOP 07.3.3), per100sek. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_district_heat_intensity_CO2e_per100sek": [
				"25 000 000 000 000 000",
				"Värme (COICOP 04.5.5), per100sek. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_dairy_eggs_intensity_CO2e_per100sek": [
				"Läses ur datafilen vid varje analys",
				"Mat (COICOP 01.1.4), per100sek. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"CONS_housing_imputed_rent_intensity_CO2e_per100sek": [
				"Läses ur datafilen vid varje analys",
				"Boende (COICOP 04.2.1), per100sek. Datafil: Konsumtionsbaserade utsläpp per kategori (COICOP) för medelinvånare."
			],
			"GOODS_secondhand_share": [
				"Läses ur datafilen vid varje analys",
				"Secondhand_Frequency. Datafil: Medborgarundersökning 2024 (Kött, Secondhand, Bil, Flyg)."
			],
			"MAT_meat_total_kg_percap_SE": [
				"Läses ur datafilen vid varje analys",
				"Meat_Frequency. Datafil: Medborgarundersökning 2024 (Kött, Secondhand, Bil, Flyg)."
			],
			"BYGG_municipal_husbyggande_CO2e": [
				"Läses ur datafilen vid varje analys",
				"Husbyggande. Datafil: Kommunens egna organisationsutsläpp."
			]
		}
	},
	"household_none": {
		"files": {
			"hushållens-totala-utsläpp-över-tid.json": "[{\"region\": \"X\", \"2020\": null}]"
		},
		"context": {
			"raises": "TypeError",
			"message": "float() argument must be a string or a real number, not 'NoneType'"
		}
	},
	"household_inf": {
		"files": {
			"hushållens-totala-utsläpp-över-tid.json": "[{\"region\": \"X\", \"2020\": \"inf\"}]"
		},
		"context": {
			"raises": "OverflowError",
			"message": "cannot convert float infinity to integer"
		}
	},
	"footprint_dict": {
		"files": {
			"fotavtryck-per-konsumtionskategori.json": "{\"a\": 1}"
		},
		"context": {
			"raises": "AttributeError",
			"message": "'str' object has no attribute 'get'"
		}
	},
	"footprint_number": {
		"files": {
			"fotavtryck-per-konsumtionskategori.json": "5"
		},
		"context": {
			"raises": "TypeError",
			"message": "'int' object is not iterable"
		}
	},
	"unterminated_quote": {
		"files": {
			"energianvandning_bostader_karlstad.csv": "Kategori,MWh\n\"Per person,6.67\n"
		},
		"context": {
			"result": 9444
		}
	}
};

const DISPLAY: [number, string][] = [[1.125, "1,12"], [22.25, "22,2"], [999.5, "1 000"], [0.0001235, "0,000123"], [1e-300, "0,00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100"], [123456789.5, "123 456 790"], [-2.675, "-2,67"], [0.9995, "1,00"], [2.5, "2,50"], [3.5, "3,50"], [0.001, "0,00100"], [99.95, "100"], [1234.5, "1 234"]];

function karlstadWith(files: Record<string, string>): Kommun {
	const profile = BUNDLED.karlstad;
	if (!profile) throw new Error("karlstad is not bundled");
	return load("karlstad", { ...profile, data: { ...profile.data, ...files } });
}

describe("data.parameters with files the suite lacks", () => {
	for (const [name, s] of Object.entries(SCENARIOS)) {
		test(name, () => {
			const kommun = karlstadWith(s.files);
			if (s.context.raises) {
				expect(() => getDataContext(kommun)).toThrow(s.context.message);
				try {
					getDataContext(kommun);
				} catch (e) {
					expect((e as Error).name).toBe(s.context.raises);
				}
			} else expect(getDataContext(kommun).length).toBe(s.context.result as number);
			if (s.load_energy_data !== undefined) expect(loadEnergyData(kommun)).toBe(s.load_energy_data);
			if (s.load_consumption_data !== undefined) expect(loadConsumptionData(kommun)).toBe(s.load_consumption_data);
			if (s.load_citizen_survey !== undefined) expect(loadCitizenSurvey(kommun)).toBe(s.load_citizen_survey);
			if (s.view) {
				const rows = Object.fromEntries(
					parameterView(kommun).flatMap((sec) => sec.rows.map((r) => [r.id, [r.value_display, r.value_note]])),
				);
				for (const [id, shown] of Object.entries(s.view)) expect(rows[id]).toEqual(shown);
			}
		});
	}

	test.each(DISPLAY)("displayNumber(%p)", (x, shown) => {
		expect(displayNumber(x)).toBe(shown);
	});
});
