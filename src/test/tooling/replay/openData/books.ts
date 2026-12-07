/** IDs, author lines and opening paragraphs verified against the actual downloaded UTF-8 files. */
export const BOOKS = [
	{ id: 1342, title: "Pride and Prejudice", author: "Jane Austen", year: 1813, wikidata: "Q170583", slug: "pride-and-prejudice", opening: "It is a truth universally acknowledged," },
	{ id: 84, title: "Frankenstein", author: "Mary Wollstonecraft Shelley", year: 1818, wikidata: "Q150827", slug: "frankenstein", opening: "I am by birth a Genevese," },
	{ id: 2701, title: "Moby-Dick", author: "Herman Melville", year: 1851, wikidata: "Q174596", slug: "moby-dick", opening: "Call me Ishmael." },
	{ id: 11, title: "Alice's Adventures in Wonderland", author: "Lewis Carroll", year: 1865, wikidata: "Q92640", slug: "alice-in-wonderland", opening: "Alice was beginning to get very tired" },
	{ id: 98, title: "A Tale of Two Cities", author: "Charles Dickens", year: 1859, wikidata: "Q308918", slug: "a-tale-of-two-cities", opening: "It was the best of times," },
	{ id: 345, title: "Dracula", author: "Bram Stoker", year: 1897, wikidata: "Q41542", slug: "dracula", opening: "_3 May. Bistritz._" },
	{ id: 35, title: "The Time Machine", author: "H. G. Wells", year: 1895, wikidata: "Q627333", slug: "the-time-machine", opening: "The Time Traveller (for so it will be convenient to speak of him)" },
	{ id: 120, title: "Treasure Island", author: "Robert Louis Stevenson", year: 1883, wikidata: "Q185118", slug: "treasure-island", opening: "Squire Trelawney, Dr. Livesey," },
	{ id: 1727, title: "The Odyssey", author: "Homer", year: 1900, wikidata: "Q15628440", slug: "the-odyssey", opening: "Tell me, O Muse," },
	{ id: 145, title: "Middlemarch", author: "George Eliot", year: 1871, wikidata: "Q313129", slug: "middlemarch", opening: "Miss Brooke had that kind of beauty" },
] as const;

/** All invoice rows for these 70 codes, without date/country/price/description filtering. */
export const SELECTED_STOCK_CODES = [
	"10002", "10080", "10120", "10124A", "10124G", "10125", "10133", "10135", "11001", "15030", "15034", "15039", "15044A", "15044B", "15044C", "15044D", "15056bl", "15056n", "15056p", "15058A", "15058B", "15058C", "15060B", "15060b", "16008", "16010", "16011", "16012", "16014", "16015", "16016", "16020C", "16033", "16043", "16045", "16046", "16048", "16049", "16052", "16161G", "16161M", "16169M", "16169N", "16202A", "16206B", "17001", "17028J", "17084A", "17084J", "17164B", "17174", "17191A", "18098c", "20678", "20695", "20697", "20698", "20836", "20845", "20848", "20861", "20871", "20935", "21034", "21268", "21280", "21289", "21310", "22769", "D",
] as const;
