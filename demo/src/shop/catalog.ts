export interface Product {
  id: string;
  name: string;
  price: number;
  sizes?: string[];
}

const BAT_SIZES = ["Short Handle (SH)", "Long Handle (LH)", "Harrow"];

export const PRODUCTS: Product[] = [
  {
    id: "english-willow-bat",
    name: "Grade-A English Willow Bat",
    price: 18500,
    sizes: BAT_SIZES,
  },
  {
    id: "kashmir-willow-bat",
    name: "Kashmir Willow Bat",
    price: 4200,
    sizes: BAT_SIZES,
  },
  {
    id: "leather-match-ball",
    name: "Leather Match Ball (Pack of 6)",
    price: 3600,
  },
  {
    id: "batting-gloves",
    name: "Batting Gloves",
    price: 1900,
  },
  {
    id: "batting-pads",
    name: "Batting Pads",
    price: 2800,
  },
  {
    id: "kit-bag",
    name: "Kit Bag",
    price: 2400,
  },
];
